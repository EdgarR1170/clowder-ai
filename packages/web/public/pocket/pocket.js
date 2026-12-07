/* Clowder Pocket: static, dependency-free mobile IM shell. No PDL imports. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const FRAME = 2400;
  const MAX_PARTS = 8;
  const state = {
    config: null,
    channels: null,
    keys: null,
    cursor: localStorage.getItem('pocket.cursor') || '',
    activeView: 'concierge',
    activeThreadId: null,
    cats: [],
    decisions: [],
    threads: [],
    messages: {},
    concierge: [],
    conciergeThreadId: null,
    thinking: false,
    pollTimer: null,
    polling: false,
    resyncTimers: new Map(),
    assemblies: new Map(),
    seq: Number(localStorage.getItem('pocket.seq') || '0') || 0,
  };

  function bytesToB64(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64ToBytes(value) {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const raw = atob(padded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }
  function randomBytes(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
  }
  function randomId(prefix) {
    return `${prefix}_${bytesToB64(randomBytes(12))}`;
  }

  function clientMessageId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async function deflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function inflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function derive(config) {
    const master = b64ToBytes(config.master);
    if (master.length !== 32) throw new Error('invalid relay key');
    const hmacKey = await crypto.subtle.importKey('raw', master, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const topic = async (purpose) => {
      const signature = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(`topic:${purpose}`)));
      return `clw1${purpose === 'up' ? 'u' : 'd'}_${bytesToB64(signature).slice(0, 22)}`;
    };
    const hkdf = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
    const key = async (purpose) => {
      const bits = await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: encoder.encode(`clowder-relay-v1:${purpose}`) },
        hkdf,
        256,
      );
      return crypto.subtle.importKey('raw', new Uint8Array(bits), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    };
    return {
      server: config.server,
      kid: config.kid,
      upTopic: await topic('up'),
      downTopic: await topic('down'),
      upKey: await key('up'),
      downKey: await key('down'),
    };
  }

  function nextSeq() {
    state.seq = Math.max(state.seq + 1, Date.now());
    localStorage.setItem('pocket.seq', String(state.seq));
    return state.seq;
  }

  async function sealEnvelopes(payload, direction) {
    const compressed = await deflate(encoder.encode(JSON.stringify(payload)));
    const total = Math.max(1, Math.ceil(compressed.length / FRAME));
    if (total > MAX_PARTS) throw new Error('消息过长，请分条发送');
    const seq = nextSeq();
    const msgId = randomId('m');
    const ts = Date.now();
    const key = direction === 'up' ? state.keys.upKey : state.keys.downKey;
    const envelopes = [];
    for (let part = 1; part <= total; part += 1) {
      const iv = randomBytes(12);
      const aad = encoder.encode(`${direction}:${state.config.kid}:${seq}:${ts}:${part}:${total}`);
      const ct = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, compressed.subarray((part - 1) * FRAME, part * FRAME)),
      );
      envelopes.push({
        v: 1,
        kid: state.config.kid,
        msgId,
        part,
        total,
        seq,
        ts,
        iv: bytesToB64(iv),
        ct: bytesToB64(ct),
      });
    }
    return envelopes;
  }

  async function openEnvelope(envelope) {
    if (envelope.kid !== state.config.kid) throw new Error('device mismatch');
    if (Math.abs(Date.now() - envelope.ts) > 120000) throw new Error('clock skew');
    if (envelope.total < 1 || envelope.total > MAX_PARTS) throw new Error('fragment range');
    const aad = encoder.encode(`down:${state.config.kid}:${envelope.seq}:${envelope.ts}:${envelope.part}:${envelope.total}`);
    const plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64ToBytes(envelope.iv), additionalData: aad },
        state.keys.downKey,
        b64ToBytes(envelope.ct),
      ),
    );
    if (envelope.total === 1) return { complete: true, bytes: plain };
    const key = `${envelope.msgId}:${envelope.seq}`;
    let assembly = state.assemblies.get(key);
    if (!assembly) {
      assembly = { total: envelope.total, parts: new Map() };
      state.assemblies.set(key, assembly);
    }
    if (assembly.total !== envelope.total) throw new Error('fragment total mismatch');
    if (assembly.parts.has(envelope.part)) throw new Error('fragment duplicate');
    assembly.parts.set(envelope.part, plain);
    if (assembly.parts.size < envelope.total) return { complete: false };
    const ordered = [];
    for (let i = 1; i <= envelope.total; i += 1) {
      const chunk = assembly.parts.get(i);
      if (!chunk) return { complete: false };
      ordered.push(chunk);
    }
    state.assemblies.delete(key);
    const merged = new Uint8Array(ordered.reduce((sum, chunk) => sum + chunk.length, 0));
    let offset = 0;
    for (const chunk of ordered) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return { complete: true, bytes: merged };
  }

  function setOnline(live, label) {
    const node = $('online');
    node.className = `online ${live ? 'live' : 'offline'}`;
    node.textContent = label || (live ? '在线' : '离线');
  }

  async function postNtfy(topic, payload) {
    // Topic-endpoint POST is a simple request (no custom headers), so the
    // browser does not send a CORS preflight. ntfy stores the raw body as the
    // message; the response is intentionally opaque.
    await fetch(`${state.config.server.replace(/\/+$/, '')}/${encodeURIComponent(topic)}`, {
      method: 'POST',
      mode: 'no-cors',
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  async function sendUp(payload) {
    if (!state.keys) throw new Error('尚未配对');
    const envelopes = await sealEnvelopes(payload, 'up');
    for (const envelope of envelopes) {
      await postNtfy(state.channels.upTopic, envelope);
      if (envelopes.length > 1) await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  async function processEvent(event) {
    if (event.id) {
      state.cursor = event.id;
      localStorage.setItem('pocket.cursor', state.cursor);
    }
    if (event.event && event.event !== 'message') return false;
    if (!event.message) return false;
    try {
      const envelope = JSON.parse(event.message);
      const opened = await openEnvelope(envelope);
      if (!opened.complete) return false;
      const payload = JSON.parse(decoder.decode(await inflate(opened.bytes)));
      applyFrame(payload);
      return true;
    } catch (error) {
      console.warn('[pocket] dropped frame', error);
      return false;
    }
  }

  function startDownlink() {
    // Browser polling is blocked by ntfy.sh CORS; WSS is a cross-origin-safe
    // simple upgrade and also avoids the public polling rate limit.
    const server = state.config.server.replace(/\/+$/, '').replace(/^https:/, 'wss:');
    const query = new URLSearchParams(state.cursor ? { since: state.cursor } : {});
    const ws = new WebSocket(`${server}/${encodeURIComponent(state.channels.downTopic)}/ws?${query.toString()}`);
    state.ws = ws;
    ws.onopen = () => {
      setOnline(true, '在线');
      // Subscribe first, then request the snapshot; otherwise the downstream
      // snapshot can be published before this socket exists and is lost.
      void sendUp({ op: 'sync.request', args: {} }).catch(() => {});
    };
    ws.onmessage = (message) => {
      try {
        const event = JSON.parse(message.data);
        void processEvent(event);
      } catch {
        /* ignore keepalive frames */
      }
    };
    ws.onerror = () => setOnline(false, '离线重连');
    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.ws = null;
      setOnline(false, '离线重连');
      state.reconnectTimer = setTimeout(startDownlink, 3000);
    };
  }

  function applyFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'batch' && Array.isArray(frame.frames)) {
      for (const child of frame.frames) applyFrame(child);
      return;
    }
    if (frame.type === 'snapshot') {
      state.cats = Array.isArray(frame.cats) ? frame.cats : [];
      state.decisions = Array.isArray(frame.decisions) ? frame.decisions : [];
      state.threads = Array.isArray(frame.threads) ? frame.threads : [];
      state.conciergeThreadId = frame.concierge?.threadId || state.conciergeThreadId;
      state.concierge = withPending(frame.concierge?.messages ?? [], state.concierge);
      if (frame.activeThreadId) state.activeThreadId = frame.activeThreadId;
      if (state.activeThreadId && frame.thread?.threadId === state.activeThreadId) {
        state.messages[state.activeThreadId] = withPending(
          frame.thread.messages ?? [],
          state.messages[state.activeThreadId] ?? [],
        );
      }
      renderAll();
      return;
    }
    if (frame.type === 'thread') {
      if (frame.threadId) {
        state.messages[frame.threadId] = withPending(
          frame.messages ?? [],
          state.messages[frame.threadId] ?? [],
        );
        if (state.activeThreadId === frame.threadId) renderThread();
        if (frame.title && !state.threads.some((thread) => thread.id === frame.threadId)) {
          state.threads.unshift({ id: frame.threadId, title: frame.title });
        }
      }
      return;
    }
    if (frame.type === 'message' && frame.threadId && frame.message) {
      const incoming = uiMessage(frame.message);
      const list = state.messages[frame.threadId] ?? (state.messages[frame.threadId] = []);
      const index = list.findIndex((message) => message.id && message.id === incoming.id);
      if (index >= 0) list[index] = { ...list[index], ...incoming, pending: false };
      else list.push(incoming);
      if (incoming.role === 'user') {
        clearPending(frame.threadId, incoming.clientMessageId, incoming.text);
        if (frame.threadId === state.conciergeThreadId) clearPending(null, incoming.clientMessageId, incoming.text);
      }
      if (frame.threadId === state.activeThreadId) renderThread();
      if (frame.threadId === state.conciergeThreadId) {
        const cIndex = state.concierge.findIndex((message) => message.id && message.id === incoming.id);
        if (cIndex >= 0) state.concierge[cIndex] = incoming;
        else state.concierge.push(incoming);
        state.concierge = sortedMessages(state.concierge);
        renderConcierge();
      }
      if (incoming.role === 'cat') {
        state.thinking = false;
        clearPending(frame.threadId);
        if (frame.threadId === state.conciergeThreadId) clearPending(null);
        clearResync(frame.threadId);
        clearResync(null);
        renderThinking();
      }
      return;
    }
    if (frame.type === 'ack') {
      const threadId = typeof frame.threadId === 'string' ? frame.threadId : null;
      clearPending(threadId, frame.clientMsgId);
      if (threadId === state.conciergeThreadId) clearPending(null, frame.clientMsgId);
      return;
    }
    if (frame.type === 'turn_started' || frame.type === 'turn_completed') {
      state.thinking = frame.type === 'turn_started';
      if (!state.thinking) {
        clearResync(frame.threadId || null);
        clearResync(null);
      }
      renderThinking();
    }
  }

  function uiMessage(message) {
    const isUser = message.type === 'user' || (!message.catId && message.role !== 'cat');
    return {
      ...message,
      role: isUser ? 'user' : 'cat',
      text: message.text ?? message.content ?? '',
      catName: message.catName || message.catId || '',
      timestamp: Number(message.timestamp) || 0,
    };
  }

  function sortedMessages(list) {
    return [...list].sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
  }

  function withPending(serverMessages, previous) {
    const server = serverMessages.map(uiMessage);
    const pending = previous.filter(
      (message) =>
        message.pending &&
        !server.some(
          (item) =>
            (message.clientMessageId && item.clientMessageId === message.clientMessageId) ||
            (item.role === 'user' && item.text === message.text),
        ),
    );
    return sortedMessages([...server, ...pending]);
  }

  function clearPending(threadId, clientMessageId, text) {
    const remove = (list) =>
      list.filter((message) => {
        if (!message.pending) return true;
        if (clientMessageId && message.clientMessageId === clientMessageId) return false;
        return text ? message.text !== text : true;
      });
    if (threadId && state.messages[threadId]) state.messages[threadId] = remove(state.messages[threadId]);
    state.concierge = remove(state.concierge);
  }

  function clearResync(threadId) {
    const key = threadId || 'concierge';
    const timers = state.resyncTimers.get(key);
    if (!timers) return;
    for (const timer of timers) clearTimeout(timer);
    state.resyncTimers.delete(key);
  }

  function scheduleResync(threadId, kind) {
    const key = threadId || 'concierge';
    clearResync(key);
    const timers = [6000, 15000, 30000].map((delay) =>
      setTimeout(() => {
        if (!state.thinking) return;
        const op = kind === 'thread' ? 'thread.fetch' : 'sync.request';
        const args = kind === 'thread' ? { threadId, limit: 30 } : {};
        void sendUp({ op, args }).catch(() => {});
      }, delay),
    );
    state.resyncTimers.set(key, timers);
  }

  function messageNode(message) {
    const node = document.createElement('div');
    node.className = `message ${message.role === 'user' ? 'user' : 'cat'}${message.pending ? ' pending' : ''}`;
    if (message.catName) {
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = message.catName;
      node.append(who);
    }
    node.append(document.createTextNode(message.text || ''));
    return node;
  }

  function renderMessages(container, list, optimistic) {
    container.replaceChildren();
    for (const message of sortedMessages([...list, ...optimistic])) container.append(messageNode(message));
    container.scrollTop = container.scrollHeight;
  }

  function renderConcierge() {
    const pending = $('pending');
    pending.replaceChildren();
    for (const decision of state.decisions) {
      const card = document.createElement('article');
      card.className = 'pending-card';
      const title = document.createElement('h3');
      title.textContent = `${decision.catName || '猫猫'} · 需要你拍板`;
      const summary = document.createElement('p');
      summary.textContent = decision.summary || decision.title || '待确认事项';
      const actions = document.createElement('div');
      actions.className = 'pending-actions';
      const approve = document.createElement('button');
      approve.className = 'approve';
      approve.type = 'button';
      approve.textContent = '允许';
      approve.onclick = () => void resolveDecision(decision, 'approve');
      const reject = document.createElement('button');
      reject.className = 'reject';
      reject.type = 'button';
      reject.textContent = '拒绝';
      reject.onclick = () => void resolveDecision(decision, 'reject');
      actions.append(approve, reject);
      card.append(title, summary, actions);
      pending.append(card);
    }
    renderMessages($('concierge-messages'), state.concierge, []);
    const count = state.decisions.length;
    $('badge').hidden = count === 0;
    $('badge').textContent = String(count);
  }

  function renderThreads() {
    const list = $('thread-list');
    list.replaceChildren();
    for (const thread of state.threads) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'thread-row';
      const title = document.createElement('strong');
      title.textContent = thread.title || thread.id;
      const meta = document.createElement('small');
      meta.textContent = thread.catName || thread.lastMessage || '打开会话';
      button.append(title, meta);
      button.onclick = () => void openThread(thread.id, thread.title);
      list.append(button);
    }
    const mentions = $('mention-list');
    mentions.replaceChildren();
    const rank = (cat) => {
      if (cat.id === 'jinge') return 0;
      if (cat.accountRef || cat.configurationSource === 'managed_account') return 1;
      return 2;
    };
    const available = state.cats
      .filter((cat) => {
        if (cat.roster && typeof cat.roster === 'object') return cat.roster.available !== false;
        return cat.available !== false;
      })
      .sort((a, b) => rank(a) - rank(b));
    for (const cat of available) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `@${cat.nickname || cat.name || cat.id}`;
      button.onclick = () => insertMention(cat);
      mentions.append(button);
    }
  }

  function renderThread() {
    const thread = state.threads.find((item) => item.id === state.activeThreadId);
    $('thread-title').textContent = thread?.title || state.activeThreadId || '选择一个会话';
    renderMessages($('thread-messages'), state.messages[state.activeThreadId] || [], []);
    renderThinking();
  }

  function renderThinking() {
    $('thinking').hidden = !state.thinking;
  }

  function renderAll() {
    renderConcierge();
    renderThreads();
    renderThread();
  }

  function insertMention(cat) {
    const input = $('thread-input');
    const mention = `@${cat.nickname || cat.name || cat.id} `;
    input.value = `${input.value}${mention}`;
    input.focus();
  }

  async function resolveDecision(decision, action) {
    const id = decision.id || decision.decisionId;
    if (!id) return;
    state.decisions = state.decisions.filter((item) => (item.id || item.decisionId) !== id);
    renderConcierge();
    try {
      await sendUp({ op: 'decision.resolve', args: { decisionId: id, action } });
    } catch {
      setOnline(false, '发送失败');
    }
  }

  async function openThread(threadId, title) {
    state.activeThreadId = threadId;
    state.thinking = false;
    $('thread-drawer').hidden = true;
    $('thread-title').textContent = title || threadId;
    renderThread();
    try {
      await sendUp({ op: 'thread.fetch', args: { threadId, limit: 30 } });
    } catch {
      setOnline(false, '拉取失败');
    }
  }

  function showSetup(message) {
    $('setup').hidden = false;
    $('setup-error').textContent = message || '';
  }

  function bindSetup() {
    $('setup-connect').onclick = () => {
      const raw = $('setup-link').value.trim();
      try {
        const parsed = new URL(raw);
        const params = new URLSearchParams(parsed.hash.replace(/^#/, ''));
        if (!params.get('relay') || !params.get('k') || !params.get('kid')) throw new Error('链接缺少配对参数');
        localStorage.setItem(
          'pocket.relay',
          JSON.stringify({ server: params.get('relay'), master: params.get('k'), kid: params.get('kid') }),
        );
        location.reload();
      } catch (error) {
        $('setup-error').textContent = error instanceof Error ? error.message : '链接无效';
      }
    };
  }

  async function boot() {
    bindSetup();
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker
        .register('./sw.js', { scope: './' })
        .then((registration) => registration.update())
        .catch(() => {});
    }
    const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
    let config = null;
    if (hash.get('relay') && hash.get('k') && hash.get('kid')) {
      config = { server: hash.get('relay'), master: hash.get('k'), kid: hash.get('kid') };
      localStorage.setItem('pocket.relay', JSON.stringify(config));
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    } else {
      try {
        config = JSON.parse(localStorage.getItem('pocket.relay') || 'null');
      } catch {
        config = null;
      }
    }
    if (!config || !/^https:\/\//.test(config.server || '')) {
      showSetup('还没有加密信箱配置。');
      return;
    }
    state.config = config;
    try {
      state.channels = await derive(config);
      state.keys = { upKey: state.channels.upKey, downKey: state.channels.downKey };
    } catch (error) {
      showSetup(error instanceof Error ? error.message : '密钥无效');
      return;
    }
    $('setup').hidden = true;
    const deepThread = hash.get('thread');
    if (deepThread) state.activeThreadId = deepThread;
    bindUi();
    renderAll();
    setOnline(false, '连接中');
    // The initial sync is sent by ws.onopen after the subscription is live.
    startDownlink();
  }

  function bindUi() {
    document.querySelectorAll('.mode-dock button').forEach((button) => {
      button.addEventListener('click', () => {
        const view = button.dataset.view;
        state.activeView = view;
        document.querySelectorAll('.mode-dock button').forEach((item) => item.classList.toggle('active', item === button));
        $('concierge-view').classList.toggle('active', view === 'concierge');
        $('threads-view').classList.toggle('active', view === 'threads');
        $('view-title').textContent = view === 'concierge' ? '猫猫球' : '多猫会话';
        if (view === 'threads') renderThread();
      });
    });
    $('open-threads').onclick = () => {
      renderThreads();
      $('thread-drawer').hidden = false;
    };
    $('close-threads').onclick = () => {
      $('thread-drawer').hidden = true;
    };
    $('concierge-form').onsubmit = async (event) => {
      event.preventDefault();
      const input = $('concierge-input');
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      const clientMsgId = clientMessageId();
      state.concierge.push({ role: 'user', type: 'user', text, pending: true, clientMessageId: clientMsgId, timestamp: Date.now() });
      state.thinking = true;
      renderConcierge();
      renderThinking();
      scheduleResync(null, 'sync');
      try {
        await sendUp({ op: 'concierge.send', args: { text, clientMsgId } });
      } catch {
        state.thinking = false;
        renderThinking();
        setOnline(false, '发送失败');
      }
    };
    $('thread-form').onsubmit = async (event) => {
      event.preventDefault();
      const input = $('thread-input');
      const text = input.value.trim();
      if (!text || !state.activeThreadId) return;
      input.value = '';
      const threadId = state.activeThreadId;
      const clientMsgId = clientMessageId();
      const list = state.messages[threadId] || (state.messages[threadId] = []);
      list.push({ role: 'user', type: 'user', text, pending: true, clientMessageId: clientMsgId, timestamp: Date.now() });
      state.thinking = true;
      renderThread();
      const mentions = [...text.matchAll(/@([^\s]+)/g)].map((match) => match[1]);
      scheduleResync(threadId, 'thread');
      try {
        await sendUp({
          op: 'thread.send',
          args: { threadId, text, ...(mentions.length ? { mentions } : {}), clientMsgId },
        });
      } catch {
        state.thinking = false;
        renderThread();
        setOnline(false, '发送失败');
      }
    };
    $('setup-connect').onclick = () => {
      const raw = $('setup-link').value.trim();
      try {
        const parsed = new URL(raw);
        const params = new URLSearchParams(parsed.hash.replace(/^#/, ''));
        if (!params.get('relay') || !params.get('k') || !params.get('kid')) throw new Error('链接缺少配对参数');
        localStorage.setItem(
          'pocket.relay',
          JSON.stringify({ server: params.get('relay'), master: params.get('k'), kid: params.get('kid') }),
        );
        location.reload();
      } catch (error) {
        $('setup-error').textContent = error instanceof Error ? error.message : '链接无效';
      }
    };
    window.addEventListener('online', () => {
      if (!state.ws) startDownlink();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !state.ws) startDownlink();
    });
  }

  boot().catch((error) => showSetup(error instanceof Error ? error.message : '启动失败'));
})();
