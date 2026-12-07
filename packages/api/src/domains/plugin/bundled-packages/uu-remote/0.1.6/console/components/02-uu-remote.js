/* official.uu-remote — Native Console Portrait Rotation, Drag-Scroll & Built-in Upright Pinyin Keyboard */
(function () {
  'use strict';

  const PLUGIN_ID = 'official.uu-remote';
  if (typeof PDL_COMPONENTS === 'object' && PDL_COMPONENTS) {
    PDL_COMPONENTS['plugin:official.uu-remote/hud'] = function () {
      return '';
    };
  }

  if (window.__CLOWDER_UU_REMOTE_CONSOLE__) {
    window.__CLOWDER_UU_REMOTE_CONSOLE__.refresh();
    return;
  }

  const SESSION_ROT_KEY = 'clowder.uuRemote.rot.v2';
  const PREFS_KEY = 'clowder.uuRemote.prefs';
  const WIDTH_PRESETS = [412, 375, 460];
  const QUICK_PHRASES = ['继续推进', '按推荐方案执行', '跑测试并汇报', '汇总当前进度', '先暂停等我回电脑'];

  const EN_ROWS = [
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm'],
  ];

  const NUM_ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['-', '/', ':', ';', '(', ')', '"', "'", '@', '¥'],
    ['?', '!', '，', '。', '_', '#', '*', '~'],
  ];

  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      return {
        lastRot: ['cw', 'ccw', 'upright'].includes(raw.lastRot) ? raw.lastRot : 'cw',
        widthPreset: WIDTH_PRESETS.includes(Number(raw.widthPreset)) ? Number(raw.widthPreset) : 412,
        phrasesOpen: Boolean(raw.phrasesOpen),
        imeLang: raw.imeLang === 'en' ? 'en' : 'zh',
        imeBackend: raw.imeBackend === 'local' ? 'local' : 'system',
      };
    } catch {
      return { lastRot: 'cw', widthPreset: 412, phrasesOpen: false, imeLang: 'zh', imeBackend: 'system' };
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          lastRot: state.lastRot,
          widthPreset: state.widthPreset,
          phrasesOpen: state.phrasesOpen,
          imeLang: state.imeLang === 'num' ? 'zh' : state.imeLang,
          imeBackend: state.imeBackend,
        }),
      );
    } catch {
      /* ignore quota */
    }
  }

  function initialRot() {
    try {
      const url = new URL(window.location.href);
      const q = url.searchParams.get('uu_rot');
      if (q && ['off', 'cw', 'ccw', 'upright'].includes(q)) {
        url.searchParams.delete('uu_rot');
        window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
        sessionStorage.setItem(SESSION_ROT_KEY, q);
        return q;
      }
      const saved = sessionStorage.getItem(SESSION_ROT_KEY);
      if (saved && ['off', 'cw', 'ccw', 'upright'].includes(saved)) return saved;
    } catch {
      /* ignore */
    }
    if (window.innerHeight > window.innerWidth * 1.2 && window.innerWidth >= 320) return 'upright';
    return 'off';
  }

  const prefs = loadPrefs();
  const state = {
    rot: initialRot(),
    lastRot: prefs.lastRot,
    widthPreset: prefs.widthPreset,
    manualKbdLift: false,
    phrasesOpen: prefs.phrasesOpen,
    navOpen: false,
    panelOpen: false,
    scale: 1,
    draftReadyToSend: false,
    manualOffOnPortrait: false,
    imeOpen: false,
    imeLang: prefs.imeLang, // 'zh' | 'en' | 'num'
    imePrevLang: prefs.imeLang,
    imeShift: false,
    imeBuffer: '',
    imeDisplayPy: '',
    imeCandidates: [],
    imeBackend: prefs.imeBackend,
    systemImeSupported: prefs.imeBackend === 'system',
    osComposing: false,
    osCompText: '',
    osEnglishWarn: false,
    osEnglishRun: '',
  };
  if (state.rot !== 'off') state.lastRot = state.rot;

  let pillEl = null;
  let barEl = null;
  let scrimEl = null;
  let imeEl = null;
  let activeInputEl = null;
  let rafInertia = 0;
  let swallowClickUntil = 0;
  let bsHoldTimer = 0;
  let bsRepeatTimer = 0;
  let systemImeQueue = [];
  let systemImeInFlight = null;
  let systemImeProbe = null;
  let systemImeLastLetterAt = 0;
  let sessionCsrfPromise = null;

  function apiBaseUrl() {
    if (location.port === '3003') return `${location.protocol}//${location.hostname}:3004`;
    return location.origin;
  }

  async function getSessionCsrfToken() {
    if (!sessionCsrfPromise) {
      sessionCsrfPromise = fetch(`${apiBaseUrl()}/api/session`, { credentials: 'include' })
        .then((response) => (response.ok ? response.json() : null))
        .then((body) => (body && typeof body.csrfToken === 'string' ? body.csrfToken : ''))
        .catch(() => '');
    }
    return sessionCsrfPromise;
  }

  async function callSystemIme(tokens) {
    const csrfToken = await getSessionCsrfToken();
    const response = await fetch(`${apiBaseUrl()}/api/plugins/official.uu-remote/panel/rpc`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      },
      body: JSON.stringify({ op: 'system-ime', payload: { tokens } }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.error) throw new Error(body.error || `系统输入法请求失败 (${response.status})`);
    return body.result || { ok: false, supported: false, sent: false };
  }

  function fallbackToLocalIme() {
    if (state.imeBackend !== 'local') {
      state.imeBackend = 'local';
      state.systemImeSupported = false;
      savePrefs();
      renderIme();
    }
  }

  function flushSystemImeQueue() {
    if (systemImeInFlight) return systemImeInFlight;
    systemImeInFlight = (async () => {
      while (systemImeQueue.length > 0) {
        const batch = systemImeQueue.splice(0, 16);
        try {
          const result = await callSystemIme(batch);
          if (!result || result.supported === false) {
            fallbackToLocalIme();
            break;
          }
        } catch {
          fallbackToLocalIme();
          break;
        }
      }
    })().finally(() => {
      systemImeInFlight = null;
      if (systemImeQueue.length > 0 && state.imeBackend === 'system') void flushSystemImeQueue();
    });
    return systemImeInFlight;
  }

  function sendSystemTokens(tokens) {
    if (!Array.isArray(tokens) || tokens.length === 0) return Promise.resolve();
    if (state.imeBackend !== 'system') return Promise.resolve();
    systemImeQueue.push(...tokens.slice(0, 16));
    return flushSystemImeQueue();
  }

  function probeSystemIme() {
    if (systemImeProbe) return systemImeProbe;
    if (state.imeBackend !== 'system') return Promise.resolve(false);
    systemImeProbe = callSystemIme([])
      .then((result) => {
        const supported = Boolean(result && result.supported);
        state.systemImeSupported = supported;
        if (!supported) fallbackToLocalIme();
        return supported;
      })
      .catch(() => {
        fallbackToLocalIme();
        return false;
      })
      .finally(() => {
        systemImeProbe = null;
      });
    return systemImeProbe;
  }

  function clearSystemCompositionState() {
    state.osComposing = false;
    state.osCompText = '';
    state.osEnglishWarn = false;
    state.osEnglishRun = '';
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function commitSystemComposition() {
    if (!state.osComposing) return;
    await sendSystemTokens(['space']);
    await sleep(60);
    state.osComposing = false;
    state.osCompText = '';
  }

  function isPluginEnabled() {
    if (typeof plugOn === 'function') {
      try {
        return Boolean(plugOn(PLUGIN_ID));
      } catch {
        return true;
      }
    }
    return true;
  }

  function widthLabel(w) {
    if (w <= 380) return '大字';
    if (w >= 450) return '紧凑';
    return '412w';
  }

  function isEditableTextInput(el) {
    if (!el || !el.matches) return false;
    if (el.tagName === 'TEXTAREA') return !el.disabled && !el.readOnly;
    if (el.tagName === 'INPUT') {
      const type = String(el.type || 'text').toLowerCase();
      if (['button', 'checkbox', 'radio', 'range', 'file', 'submit', 'reset', 'color', 'hidden'].includes(type)) {
        return false;
      }
      return !el.disabled && !el.readOnly;
    }
    return Boolean(el.isContentEditable);
  }

  function resolveTargetInput() {
    if (activeInputEl && activeInputEl.isConnected && isEditableTextInput(activeInputEl)) {
      return activeInputEl;
    }
    const fallback = document.querySelector('#chat-input, .composer textarea, [data-key="composer"] textarea');
    if (fallback) activeInputEl = fallback;
    return fallback;
  }

  function setNativeInputValue(el, nextValue, nextCaret) {
    const isInput = el.tagName === 'INPUT';
    const proto = isInput
      ? window.HTMLInputElement && window.HTMLInputElement.prototype
      : window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && desc.set) desc.set.call(el, nextValue);
    else el.value = nextValue;
    if (typeof el.setSelectionRange === 'function' && typeof nextCaret === 'number') {
      try {
        el.setSelectionRange(nextCaret, nextCaret);
      } catch {
        /* ignore non-selectable input types */
      }
    }
  }

  function insertAtCaret(text) {
    if (!text) return;
    const el = resolveTargetInput();
    if (!el) return;
    if (document.activeElement !== el) {
      el.focus();
    }
    const cur = String(el.value || '');
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
    const nextVal = cur.slice(0, start) + text + cur.slice(end);
    const nextCaret = start + text.length;
    setNativeInputValue(el, nextVal, nextCaret);
    let ev;
    try {
      ev = new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' });
    } catch {
      ev = new Event('input', { bubbles: true });
    }
    el.dispatchEvent(ev);
    if (el.tagName === 'TEXTAREA' && nextCaret >= nextVal.length - 2) {
      el.scrollTop = el.scrollHeight;
    }
  }

  function deleteAtCaret() {
    if (state.imeBackend === 'system' && state.imeLang === 'zh' && state.osComposing) {
      void sendSystemTokens(['bs']);
      return;
    }
    if (state.imeBuffer.length > 0) {
      state.imeBuffer = state.imeBuffer.slice(0, -1);
      refreshImeQuery();
      renderIme();
      return;
    }
    const el = resolveTargetInput();
    if (!el) return;
    if (document.activeElement !== el) el.focus();
    const cur = String(el.value || '');
    if (!cur.length) return;
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
    let delStart = start;
    if (start === end) {
      if (start <= 0) return;
      // Handle UTF-16 surrogate pairs cleanly
      const prevCode = cur.charCodeAt(start - 1);
      delStart = prevCode >= 0xdc00 && prevCode <= 0xdfff && start >= 2 ? start - 2 : start - 1;
    }
    const nextVal = cur.slice(0, delStart) + cur.slice(end);
    setNativeInputValue(el, nextVal, delStart);
    let ev;
    try {
      ev = new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' });
    } catch {
      ev = new Event('input', { bubbles: true });
    }
    el.dispatchEvent(ev);
  }

  function refreshImeQuery() {
    const engine = window.__CLOWDER_UU_IME__;
    if (!state.imeBuffer || !engine || typeof engine.query !== 'function') {
      state.imeDisplayPy = state.imeBuffer;
      state.imeCandidates = state.imeBuffer ? [{ text: state.imeBuffer, consume: state.imeBuffer.length }] : [];
      return;
    }
    const res = engine.query(state.imeBuffer);
    state.imeDisplayPy = res.displayPinyin || state.imeBuffer;
    state.imeCandidates = res.candidates || [];
  }

  function pickCandidate(index) {
    const cand = state.imeCandidates[index];
    if (!cand) {
      if (state.imeBuffer) {
        insertAtCaret(state.imeBuffer);
        state.imeBuffer = '';
        refreshImeQuery();
        renderIme();
      }
      return;
    }
    if (window.__CLOWDER_UU_IME__ && typeof window.__CLOWDER_UU_IME__.recordPick === 'function') {
      window.__CLOWDER_UU_IME__.recordPick(cand.text);
    }
    insertAtCaret(cand.text);
    const rawNoQuote = state.imeBuffer.replace(/'/g, '');
    const remaining = rawNoQuote.slice(cand.consume || rawNoQuote.length);
    state.imeBuffer = remaining;
    refreshImeQuery();
    renderIme();
  }

  function openImeKeyboard(focusComposerIfNeeded) {
    if (focusComposerIfNeeded) {
      const el = resolveTargetInput();
      if (el && document.activeElement !== el) el.focus();
    }
    if (state.imeBackend === 'system') void probeSystemIme();
    if (!state.imeOpen) {
      state.imeOpen = true;
      syncAll();
    } else {
      renderIme();
    }
  }

  function closeImeKeyboard() {
    clearBackspaceTimers();
    clearSystemCompositionState();
    state.imeBuffer = '';
    state.imeDisplayPy = '';
    state.imeCandidates = [];
    if (state.imeOpen) {
      state.imeOpen = false;
      syncAll();
    }
  }

  function clearBackspaceTimers() {
    if (bsHoldTimer) {
      clearTimeout(bsHoldTimer);
      bsHoldTimer = 0;
    }
    if (bsRepeatTimer) {
      clearInterval(bsRepeatTimer);
      bsRepeatTimer = 0;
    }
  }

  function setRot(nextRot) {
    const valid = ['off', 'cw', 'ccw', 'upright'].includes(nextRot) ? nextRot : 'off';
    state.rot = valid;
    if (valid !== 'off') {
      state.lastRot = valid;
      state.manualOffOnPortrait = false;
      savePrefs();
    } else {
      if (window.innerHeight > window.innerWidth * 1.2) {
        state.manualOffOnPortrait = true;
      }
      state.navOpen = false;
      state.panelOpen = false;
      state.manualKbdLift = false;
      state.imeOpen = false;
      state.imeBuffer = '';
      setAppNavOpen(false);
    }
    try {
      sessionStorage.setItem(SESSION_ROT_KEY, valid);
    } catch {
      /* ignore */
    }
    syncAll();
  }

  function setAppNavOpen(open) {
    state.navOpen = Boolean(open);
    const app = document.querySelector('.app');
    if (app) app.classList.toggle('nav-open', state.navOpen);
    const v2 = document.querySelector('.v2-shell');
    if (v2) v2.classList.toggle('nav-open', state.navOpen);
    if (state.navOpen) {
      document.documentElement.setAttribute('data-uu-nav-open', '1');
    } else {
      document.documentElement.removeAttribute('data-uu-nav-open');
    }
    renderBar();
  }

  function insertIntoNativeComposer(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (typeof A === 'object' && A && typeof A.insert === 'function') {
      try {
        A.insert({ into: 'chat-input', text: clean, mode: 'replace' });
        state.draftReadyToSend = true;
        renderBar();
        return;
      } catch {
        /* fall through */
      }
    }
    const ta = document.querySelector('#chat-input, .composer textarea, [data-key="composer"] textarea');
    if (ta) {
      setNativeInputValue(ta, clean, clean.length);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      state.draftReadyToSend = true;
      renderBar();
    }
  }

  function sendNativeComposer() {
    if (state.imeBackend === 'system' && state.imeLang === 'zh' && state.osComposing) {
      void (async () => {
        await commitSystemComposition();
        sendNativeComposer();
      })();
      return;
    }
    if (state.imeBuffer) {
      pickCandidate(0);
    }
    state.draftReadyToSend = false;
    if (typeof A === 'object' && A && typeof A.send === 'function') {
      try {
        A.send({ for: 'chat-input' });
        closeImeKeyboard();
        renderBar();
        return;
      } catch {
        /* fall through */
      }
    }
    const btn = document.querySelector(
      '[data-key="composer"] [data-act="send"], .composer [data-act="send"], button[aria-label*="发送"], button[aria-label*="Send"]',
    );
    if (btn && !btn.disabled) btn.click();
    closeImeKeyboard();
    renderBar();
  }

  function handleImeKeyAction(keyType, keyVal) {
    const systemZh = state.imeBackend === 'system' && state.imeLang === 'zh';
    if (systemZh) {
      if (keyType === 'char' && /^[a-z]$/.test(keyVal)) {
        systemImeLastLetterAt = Date.now();
        state.imeBuffer = '';
        void sendSystemTokens([keyVal]);
        renderIme();
        return;
      }
      if (keyType === 'sep') {
        void sendSystemTokens(['quote']);
        return;
      }
      if (keyType === 'shift') {
        void sendSystemTokens(['shift']);
        renderIme();
        return;
      }
      if (keyType === 'space') {
        if (state.osComposing) void sendSystemTokens(['space']);
        else insertAtCaret(' ');
        return;
      }
      if (keyType === 'bs') {
        if (state.osComposing) void sendSystemTokens(['bs']);
        else deleteAtCaret();
        return;
      }
      if (keyType === 'at' || keyType === 'punct' || keyType === 'quick') {
        void (async () => {
          await commitSystemComposition();
          insertAtCaret(keyType === 'at' ? '@' : keyVal);
        })();
        return;
      }
      if (keyType === 'newline') {
        void (async () => {
          await commitSystemComposition();
          insertAtCaret('\n');
        })();
        return;
      }
      if (keyType === 'send') {
        void (async () => {
          await commitSystemComposition();
          sendNativeComposer();
        })();
        return;
      }
    }

    if (keyType === 'char') {
      if (state.imeLang === 'zh' && /^[a-z]$/.test(keyVal)) {
        state.imeBuffer += keyVal;
        refreshImeQuery();
        renderIme();
        return;
      }
      const outChar = state.imeLang === 'en' && state.imeShift ? keyVal.toUpperCase() : keyVal;
      if (state.imeShift) state.imeShift = false;
      insertAtCaret(outChar);
      renderIme();
      return;
    }

    if (keyType === 'sep') {
      if (state.imeBuffer && !state.imeBuffer.endsWith("'")) {
        state.imeBuffer += "'";
        refreshImeQuery();
      } else {
        insertAtCaret('，');
      }
      renderIme();
      return;
    }

    if (keyType === 'shift') {
      state.imeShift = !state.imeShift;
      renderIme();
      return;
    }

    if (keyType === 'lang') {
      if (state.imeBuffer) {
        insertAtCaret(state.imeBuffer);
        state.imeBuffer = '';
        refreshImeQuery();
      }
      state.imeLang = state.imeLang === 'zh' ? 'en' : 'zh';
      state.imePrevLang = state.imeLang;
      state.imeShift = false;
      savePrefs();
      renderIme();
      return;
    }

    if (keyType === 'num') {
      if (state.imeBuffer) pickCandidate(0);
      if (state.imeLang === 'num') {
        state.imeLang = state.imePrevLang || 'zh';
      } else {
        state.imePrevLang = state.imeLang;
        state.imeLang = 'num';
      }
      renderIme();
      return;
    }

    if (keyType === 'space') {
      if (state.imeBuffer) {
        pickCandidate(0);
      } else {
        insertAtCaret(' ');
      }
      return;
    }

    if (keyType === 'at') {
      if (state.imeBuffer) pickCandidate(0);
      insertAtCaret('@');
      return;
    }

    if (keyType === 'newline') {
      if (state.imeBuffer) pickCandidate(0);
      insertAtCaret('\n');
      return;
    }

    if (keyType === 'clear') {
      state.imeBuffer = '';
      refreshImeQuery();
      const el = resolveTargetInput();
      if (el) {
        setNativeInputValue(el, '', 0);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      renderIme();
      return;
    }

    if (keyType === 'punct') {
      if (state.imeBuffer) pickCandidate(0);
      insertAtCaret(keyVal);
      return;
    }

    if (keyType === 'send') {
      if (state.imeBuffer) {
        pickCandidate(0);
      } else {
        sendNativeComposer();
      }
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderIme() {
    if (!imeEl) return;
    let html = '<div class="uu-ime-top">';
    if (state.imeBackend === 'system') {
      if (state.osEnglishWarn) {
        html +=
          '<button type="button" class="uu-ime-cand" data-ime-fix-english="1" data-tone="warn">⇄ 点此按 Shift 切回中文</button>';
      } else if (state.osComposing) {
        html +=
          '<span class="uu-ime-py-badge uu-ime-system-badge">' +
          escapeHtml(state.osCompText || '系统输入法组词中…') +
          '</span>';
        html += '<div class="uu-ime-cands">';
        html += '<button type="button" class="uu-ime-cand" data-ime-sys-key="space" data-primary="1">1. 首选上屏</button>';
        for (let i = 2; i <= 5; i++) {
          html += '<button type="button" class="uu-ime-cand" data-ime-sys-key="' + i + '">' + i + '</button>';
        }
        html += '<button type="button" class="uu-ime-cand" data-ime-sys-key="prev">◀上页</button>';
        html += '<button type="button" class="uu-ime-cand" data-ime-sys-key="next">▶下页</button>';
        html += '<button type="button" class="uu-ime-cand" data-ime-sys-key="esc" data-tone="warn">取消</button>';
        html += '</div>';
      } else {
        html += '<button type="button" class="uu-ime-cand" data-ime-engine="1" title="切换系统/离线词表">引擎:系统</button>';
        html += '<button type="button" class="uu-ime-cand" data-ime-sys-key="shift">Shift中英</button>';
        html += '<div class="uu-ime-cands">';
        html += '<button type="button" class="uu-ime-cand" data-quick="1" data-ime-quick="@">@选猫</button>';
        for (let i = 0; i < QUICK_PHRASES.length; i++) {
          const qp = escapeHtml(QUICK_PHRASES[i]);
          html +=
            '<button type="button" class="uu-ime-cand" data-quick="1" data-ime-quick="' + qp + '">' + qp + '</button>';
        }
        html += '</div>';
      }
      html += '<button type="button" class="uu-ime-hide-btn" data-ime-hide="1" title="收起键盘">▾</button>';
      html += '</div>';
    } else {
    if (state.imeBuffer) {
      html += '<span class="uu-ime-py-badge">' + escapeHtml(state.imeDisplayPy || state.imeBuffer) + '</span>';
      html += '<div class="uu-ime-cands">';
      for (let i = 0; i < state.imeCandidates.length; i++) {
        const c = state.imeCandidates[i];
        html +=
          '<button type="button" class="uu-ime-cand" data-ime-cand="' +
          i +
          '"' +
          (i === 0 ? ' data-primary="1"' : '') +
          '>' +
          (i === 0 ? '1.' : '') +
          escapeHtml(c.text) +
          '</button>';
      }
      html += '</div>';
    } else {
      html += '<div class="uu-ime-cands">';
      html += '<button type="button" class="uu-ime-cand" data-quick="1" data-ime-quick="@">@选猫</button>';
      for (let i = 0; i < QUICK_PHRASES.length; i++) {
        const qp = escapeHtml(QUICK_PHRASES[i]);
        html +=
          '<button type="button" class="uu-ime-cand" data-quick="1" data-ime-quick="' + qp + '">' + qp + '</button>';
      }
      html += '</div>';
    }
    html += '<button type="button" class="uu-ime-hide-btn" data-ime-hide="1" title="收起键盘">▾</button>';
    html += '</div>';
    }

    html += '<div class="uu-ime-rows">';
    if (state.imeLang === 'num') {
      html += '<div class="uu-ime-row">';
      for (let i = 0; i < NUM_ROWS[0].length; i++) {
        const k = escapeHtml(NUM_ROWS[0][i]);
        html += '<button type="button" class="uu-ime-key" data-ktype="punct" data-kval="' + k + '">' + k + '</button>';
      }
      html += '</div><div class="uu-ime-row">';
      for (let i = 0; i < NUM_ROWS[1].length; i++) {
        const k = escapeHtml(NUM_ROWS[1][i]);
        html += '<button type="button" class="uu-ime-key" data-ktype="punct" data-kval="' + k + '">' + k + '</button>';
      }
      html += '</div><div class="uu-ime-row">';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="num">ABC</button>';
      for (let i = 0; i < NUM_ROWS[2].length; i++) {
        const k = escapeHtml(NUM_ROWS[2][i]);
        html += '<button type="button" class="uu-ime-key" data-ktype="punct" data-kval="' + k + '">' + k + '</button>';
      }
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="bs">⌫</button>';
      html += '</div><div class="uu-ime-row">';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="num">返回</button>';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="lang">中/英</button>';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="newline">换行</button>';
      html += '<button type="button" class="uu-ime-key" data-wide="space" data-ktype="space">空格</button>';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="clear">清空</button>';
      html += '<button type="button" class="uu-ime-key" data-wide="send" data-ktype="send">发送 ↵</button>';
      html += '</div>';
    } else {
      const isZh = state.imeLang === 'zh';
      html += '<div class="uu-ime-row">';
      for (let i = 0; i < EN_ROWS[0].length; i++) {
        const ch = EN_ROWS[0][i];
        const disp = !isZh && state.imeShift ? ch.toUpperCase() : ch;
        html += '<button type="button" class="uu-ime-key" data-ktype="char" data-kval="' + ch + '">' + disp + '</button>';
      }
      html += '</div><div class="uu-ime-row" data-indent="1">';
      for (let i = 0; i < EN_ROWS[1].length; i++) {
        const ch = EN_ROWS[1][i];
        const disp = !isZh && state.imeShift ? ch.toUpperCase() : ch;
        html += '<button type="button" class="uu-ime-key" data-ktype="char" data-kval="' + ch + '">' + disp + '</button>';
      }
      html += '</div><div class="uu-ime-row">';
      if (isZh) {
        html +=
          '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="sep">' +
          (state.imeBuffer ? "分词'" : '，') +
          '</button>';
      } else {
        html +=
          '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="shift" data-on="' +
          (state.imeShift ? '1' : '0') +
          '">⇧</button>';
      }
      for (let i = 0; i < EN_ROWS[2].length; i++) {
        const ch = EN_ROWS[2][i];
        const disp = !isZh && state.imeShift ? ch.toUpperCase() : ch;
        html += '<button type="button" class="uu-ime-key" data-ktype="char" data-kval="' + ch + '">' + disp + '</button>';
      }
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="bs">⌫</button>';
      html += '</div><div class="uu-ime-row">';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="num">123</button>';
      html +=
        '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="lang" data-on="' +
        (isZh ? '1' : '0') +
        '">' +
        (isZh ? '中/英' : '英/中') +
        '</button>';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="at">@</button>';
      html +=
        '<button type="button" class="uu-ime-key" data-wide="space" data-ktype="space">' +
        (state.imeBuffer ? '选首选词' : isZh ? '中文拼音' : 'Space') +
        '</button>';
      html +=
        '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="punct" data-kval="' +
        (isZh ? '。' : '.') +
        '">' +
        (isZh ? '。' : '.') +
        '</button>';
      html +=
        '<button type="button" class="uu-ime-key" data-wide="send" data-ktype="send">' +
        (state.imeBuffer ? '选定' : '发送 ↵') +
        '</button>';
      html += '</div>';
    }
    html += '</div>';
    imeEl.innerHTML = html;
  }

  function ensureDom() {
    if (!document.body) return;
    if (!pillEl || !pillEl.isConnected) {
      pillEl = document.createElement('div');
      pillEl.className = 'uu-remote-pill';
      pillEl.setAttribute('data-uu-nodrag', '1');
      pillEl.innerHTML =
        '<span class="uu-remote-pill-dot"></span>' +
        '<span data-uu-act="quick-rot">UU 竖屏旋转</span>' +
        '<span class="uu-remote-pill-quick">' +
        '<button type="button" class="uu-remote-pill-mini" data-uu-act="rot-cw" title="右旋 90° 铺满手机竖屏">↻90°</button>' +
        '<button type="button" class="uu-remote-pill-mini" data-uu-act="rot-ccw" title="左旋 90° 铺满手机竖屏">↺90°</button>' +
        '</span>';
      pillEl.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-uu-act]');
        const act = btn ? btn.getAttribute('data-uu-act') : 'quick-rot';
        e.stopPropagation();
        if (act === 'rot-cw') setRot('cw');
        else if (act === 'rot-ccw') setRot('ccw');
        else setRot(state.lastRot || 'cw');
      });
      document.body.appendChild(pillEl);
    }

    if (!barEl || !barEl.isConnected) {
      barEl = document.createElement('div');
      barEl.className = 'uu-remote-bar';
      barEl.addEventListener('pointerdown', function (e) {
        // Prevent bar buttons from stealing focus from #chat-input
        if (e.target.closest('[data-uu-cmd="ime"]')) e.preventDefault();
      });
      barEl.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-uu-cmd]');
        if (!btn) return;
        e.stopPropagation();
        const cmd = btn.getAttribute('data-uu-cmd');
        if (cmd === 'nav') {
          setAppNavOpen(!state.navOpen);
        } else if (cmd === 'cw' || cmd === 'ccw' || cmd === 'upright' || cmd === 'off') {
          setRot(cmd);
        } else if (cmd === 'width') {
          const idx = WIDTH_PRESETS.indexOf(state.widthPreset);
          state.widthPreset = WIDTH_PRESETS[(idx + 1) % WIDTH_PRESETS.length];
          savePrefs();
          syncAll();
        } else if (cmd === 'panel') {
          state.panelOpen = !state.panelOpen;
          syncAll();
        } else if (cmd === 'ime') {
          if (state.imeOpen) closeImeKeyboard();
          else openImeKeyboard(true);
        } else if (cmd === 'kbd') {
          state.manualKbdLift = !state.manualKbdLift;
          syncAll();
        } else if (cmd === 'phrases') {
          state.phrasesOpen = !state.phrasesOpen;
          savePrefs();
          syncAll();
        } else if (cmd === 'phrase-fill') {
          insertIntoNativeComposer(btn.getAttribute('data-phrase') || '');
        } else if (cmd === 'phrase-send') {
          sendNativeComposer();
        }
      });
      document.body.appendChild(barEl);
    }

    if (!scrimEl || !scrimEl.isConnected) {
      scrimEl = document.createElement('div');
      scrimEl.className = 'uu-remote-scrim';
      scrimEl.addEventListener('click', function () {
        setAppNavOpen(false);
      });
      document.body.appendChild(scrimEl);
    }

    if (!imeEl || !imeEl.isConnected) {
      imeEl = document.createElement('div');
      imeEl.className = 'uu-ime-dock';
      imeEl.addEventListener('pointerdown', function (e) {
        const keyBtn = e.target.closest('.uu-ime-key');
        const hideBtn = e.target.closest('[data-ime-hide]');
        // Prevent any tap inside the virtual keyboard from blurring #chat-input!
        e.preventDefault();
        if (hideBtn) {
          closeImeKeyboard();
          return;
        }
        if (!keyBtn) return;
        keyBtn.setAttribute('data-pressed', '1');
        const ktype = keyBtn.getAttribute('data-ktype');
        const kval = keyBtn.getAttribute('data-kval') || '';
        if (ktype === 'bs') {
          deleteAtCaret();
          clearBackspaceTimers();
          bsHoldTimer = setTimeout(function () {
            bsRepeatTimer = setInterval(deleteAtCaret, 55);
          }, 360);
          return;
        }
        handleImeKeyAction(ktype, kval);
      });

      const releaseKey = function () {
        clearBackspaceTimers();
        if (!imeEl) return;
        const pressed = imeEl.querySelectorAll('[data-pressed="1"]');
        for (let i = 0; i < pressed.length; i++) pressed[i].removeAttribute('data-pressed');
      };
      window.addEventListener('pointerup', releaseKey, true);
      window.addEventListener('pointercancel', releaseKey, true);

      // Candidate & quick-phrase clicks (fires cleanly when not horizontally dragged!)
      imeEl.addEventListener('click', function (e) {
        const sysKeyBtn = e.target.closest('[data-ime-sys-key]');
        if (sysKeyBtn) {
          e.stopPropagation();
          const key = sysKeyBtn.getAttribute('data-ime-sys-key') || '';
          if (key === 'space') void sendSystemTokens(['space']);
          else if (key === 'prev') void sendSystemTokens(['prev']);
          else if (key === 'next') void sendSystemTokens(['next']);
          else if (key === 'esc') void sendSystemTokens(['esc']);
          else if (/^[2-5]$/.test(key)) void sendSystemTokens([key]);
          return;
        }
        const engineBtn = e.target.closest('[data-ime-engine]');
        if (engineBtn) {
          e.stopPropagation();
          state.imeBackend = state.imeBackend === 'system' ? 'local' : 'system';
          state.systemImeSupported = state.imeBackend === 'system';
          clearSystemCompositionState();
          state.imeBuffer = '';
          savePrefs();
          if (state.imeBackend === 'system') void probeSystemIme();
          renderIme();
          return;
        }
        const fixBtn = e.target.closest('[data-ime-fix-english]');
        if (fixBtn) {
          e.stopPropagation();
          const count = state.osEnglishRun.length;
          for (let i = 0; i < count; i++) deleteAtCaret();
          void sendSystemTokens(['shift']);
          clearSystemCompositionState();
          renderIme();
          return;
        }
        const candBtn = e.target.closest('[data-ime-cand]');
        if (candBtn) {
          e.stopPropagation();
          pickCandidate(Number(candBtn.getAttribute('data-ime-cand') || 0));
          return;
        }
        const quickBtn = e.target.closest('[data-ime-quick]');
        if (quickBtn) {
          e.stopPropagation();
          const q = quickBtn.getAttribute('data-ime-quick') || '';
          if (state.imeBackend === 'system' && state.osComposing) {
            void (async () => {
              await commitSystemComposition();
              insertAtCaret(q);
            })();
          } else {
            insertAtCaret(q);
          }
        }
      });

      document.body.appendChild(imeEl);
    }
  }

  function hasWorkbenchPanel() {
    return Boolean(document.querySelector('.split.has-panel > .panel, .v2-shell .v2-workbench'));
  }

  function renderBar() {
    if (!barEl) return;
    const nativePortrait = window.innerHeight > window.innerWidth * 1.2;
    const showPanelBtn = hasWorkbenchPanel();
    let html = '<div class="uu-remote-bar-row"><div class="uu-remote-bar-scroll">';
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="nav" data-on="' +
      (state.navOpen ? '1' : '0') +
      '">☰会话</button>';
    if (!(state.rot === 'upright' && nativePortrait)) {
      html +=
        '<button type="button" class="uu-remote-chip" data-uu-cmd="cw" data-on="' +
        (state.rot === 'cw' ? '1' : '0') +
        '">↻90°</button>';
      html +=
        '<button type="button" class="uu-remote-chip" data-uu-cmd="ccw" data-on="' +
        (state.rot === 'ccw' ? '1' : '0') +
        '">↺90°</button>';
      html +=
        '<button type="button" class="uu-remote-chip" data-uu-cmd="upright" data-on="' +
        (state.rot === 'upright' ? '1' : '0') +
        '">0°</button>';
    }
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="width">' + widthLabel(state.widthPreset) + '</button>';
    if (showPanelBtn) {
      html +=
        '<button type="button" class="uu-remote-chip" data-uu-cmd="panel" data-on="' +
        (state.panelOpen ? '1' : '0') +
        '">' +
        (state.panelOpen ? '回对话' : '工作台') +
        '</button>';
    }
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="ime" data-on="' +
      (state.imeOpen ? '1' : '0') +
      '">⌨️键盘</button>';
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="phrases" data-on="' +
      (state.phrasesOpen ? '1' : '0') +
      '">快捷</button>';
    html += '</div>';
    html += '<button type="button" class="uu-remote-chip" data-uu-cmd="off" data-tone="exit">✕桌面</button>';
    html += '</div>';

    html += '<div class="uu-remote-phrases">';
    if (state.draftReadyToSend) {
      html += '<button type="button" class="uu-remote-phrase-btn" data-uu-cmd="phrase-send" data-send="1">立即发送 ↵</button>';
    }
    for (let i = 0; i < QUICK_PHRASES.length; i++) {
      const p = escapeHtml(QUICK_PHRASES[i]);
      html +=
        '<button type="button" class="uu-remote-phrase-btn" data-uu-cmd="phrase-fill" data-phrase="' +
        p +
        '">' +
        p +
        '</button>';
    }
    html += '</div>';
    barEl.innerHTML = html;
  }

  function teardownDomAndAttrs() {
    clearBackspaceTimers();
    const root = document.documentElement;
    root.removeAttribute('data-uu-mobile');
    root.removeAttribute('data-uu-rot');
    root.removeAttribute('data-uu-ime-open');
    root.removeAttribute('data-uu-kbd-lift');
    root.removeAttribute('data-uu-phrases');
    root.removeAttribute('data-uu-panel');
    root.removeAttribute('data-uu-nav-open');
    root.removeAttribute('data-uu-dragging');
    root.style.removeProperty('--uu-vw');
    root.style.removeProperty('--uu-vh');
    root.style.removeProperty('--uu-scale');
    root.style.removeProperty('--uu-chrome-h');
    root.style.removeProperty('--uu-ime-h');
    root.style.removeProperty('--uu-transform');
    if (pillEl) {
      pillEl.remove();
      pillEl = null;
    }
    if (barEl) {
      barEl.remove();
      barEl = null;
    }
    if (scrimEl) {
      scrimEl.remove();
      scrimEl = null;
    }
    if (imeEl) {
      imeEl.remove();
      imeEl = null;
    }
  }

  function syncAll() {
    if (!isPluginEnabled()) {
      cancelInertia();
      teardownDomAndAttrs();
      return;
    }
    ensureDom();
    const root = document.documentElement;
    if (state.rot === 'off') {
      root.removeAttribute('data-uu-mobile');
      root.removeAttribute('data-uu-rot');
      root.removeAttribute('data-uu-ime-open');
      root.removeAttribute('data-uu-kbd-lift');
      root.removeAttribute('data-uu-phrases');
      root.removeAttribute('data-uu-panel');
      root.removeAttribute('data-uu-nav-open');
      root.style.removeProperty('--uu-vw');
      root.style.removeProperty('--uu-vh');
      root.style.removeProperty('--uu-scale');
      root.style.removeProperty('--uu-transform');
      state.scale = 1;
      return;
    }

    const W = Math.max(320, window.innerWidth || 1280);
    const H = Math.max(320, window.innerHeight || 720);
    const targetW = state.widthPreset;
    const chromeH = state.phrasesOpen ? 72 : 38;
    let scale = 1;
    let logicalH = H;
    let transform = 'none';

    if (state.rot === 'cw') {
      scale = H / targetW;
      logicalH = W / scale;
      transform = 'translateX(' + W + 'px) rotate(90deg) scale(' + scale.toFixed(5) + ')';
    } else if (state.rot === 'ccw') {
      scale = H / targetW;
      logicalH = W / scale;
      transform = 'translateY(' + H + 'px) rotate(-90deg) scale(' + scale.toFixed(5) + ')';
    } else {
      const nativePortrait = H > W * 1.2;
      const targetH = nativePortrait
        ? Math.max(480, Math.round(targetW * (H / W)))
        : Math.min(920, Math.max(680, Math.round(targetW * 2.05)));
      scale = nativePortrait ? Math.min(W / targetW, H / targetH) : Math.min(1, H / targetH, W / targetW);
      logicalH = H / scale;
      transform = 'translateX(-50%) scale(' + scale.toFixed(5) + ')';
    }

    state.scale = scale;
    root.setAttribute('data-uu-mobile', '1');
    root.setAttribute('data-uu-rot', state.rot);
    root.style.setProperty('--uu-vw', targetW + 'px');
    root.style.setProperty('--uu-vh', logicalH.toFixed(2) + 'px');
    root.style.setProperty('--uu-scale', scale.toFixed(5));
    root.style.setProperty('--uu-chrome-h', chromeH + 'px');
    root.style.setProperty('--uu-transform', transform);

    if (state.imeOpen) root.setAttribute('data-uu-ime-open', '1');
    else root.removeAttribute('data-uu-ime-open');

    if (state.manualKbdLift && !state.imeOpen) root.setAttribute('data-uu-kbd-lift', '1');
    else root.removeAttribute('data-uu-kbd-lift');

    if (state.phrasesOpen) root.setAttribute('data-uu-phrases', '1');
    else root.removeAttribute('data-uu-phrases');

    if (state.panelOpen && hasWorkbenchPanel()) root.setAttribute('data-uu-panel', '1');
    else root.removeAttribute('data-uu-panel');

    renderBar();
    if (state.imeOpen) renderIme();
  }

  /* ── Rotation-Aware Finger Press-and-Drag Scroll + Inertia Engine ── */
  const drag = {
    active: false,
    engaged: false,
    pointerId: null,
    startTarget: null,
    scroller: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    lastTs: 0,
    vx: 0,
    vy: 0,
  };

  function cancelInertia() {
    if (rafInertia) {
      cancelAnimationFrame(rafInertia);
      rafInertia = 0;
    }
  }

  function screenDeltaToLocal(dx, dy) {
    const s = state.scale || 1;
    if (state.rot === 'cw') {
      return { x: dy / s, y: -dx / s };
    }
    if (state.rot === 'ccw') {
      return { x: -dy / s, y: dx / s };
    }
    return { x: dx / s, y: dy / s };
  }

  function canScrollAxis(el, axis, delta) {
    if (axis === 'y') {
      const range = el.scrollHeight - el.clientHeight;
      if (range <= 2) return false;
      if (!delta) return true;
      const cs = getComputedStyle(el);
      if (cs.flexDirection === 'column-reverse') {
        return delta > 0 ? el.scrollTop < -0.5 : el.scrollTop > -(range - 0.5);
      }
      return delta > 0 ? el.scrollTop < range - 0.5 : el.scrollTop > 0.5;
    }
    const rangeX = el.scrollWidth - el.clientWidth;
    if (rangeX <= 2) return false;
    if (!delta) return true;
    return delta > 0 ? el.scrollLeft < rangeX - 0.5 : el.scrollLeft > 0.5;
  }

  function isScrollableStyle(el, axis) {
    if (el.tagName === 'TEXTAREA') return axis === 'y';
    const cs = getComputedStyle(el);
    const ov = axis === 'y' ? cs.overflowY : cs.overflowX;
    return ov === 'auto' || ov === 'scroll' || ov === 'overlay';
  }

  function findScrollable(startEl, vdx, vdy) {
    if (!startEl || !startEl.closest) return null;
    if (startEl.closest('[data-uu-nodrag], .uu-ime-rows, input[type="range"]')) return null;
    const preferY = Math.abs(vdy) >= Math.abs(vdx);
    const wantScrollTopDelta = -vdy;
    const wantScrollLeftDelta = -vdx;
    let fallback = null;

    for (let el = startEl; el && el !== document.documentElement; el = el.parentElement) {
      if (preferY && isScrollableStyle(el, 'y') && canScrollAxis(el, 'y', 0)) {
        if (!fallback) fallback = el;
        if (canScrollAxis(el, 'y', wantScrollTopDelta)) return el;
      } else if (!preferY && isScrollableStyle(el, 'x') && canScrollAxis(el, 'x', 0)) {
        if (!fallback) fallback = el;
        if (canScrollAxis(el, 'x', wantScrollLeftDelta)) return el;
      }
    }
    if (fallback) return fallback;

    for (let el = startEl; el && el !== document.documentElement; el = el.parentElement) {
      if (isScrollableStyle(el, 'y') && canScrollAxis(el, 'y', 0)) return el;
      if (isScrollableStyle(el, 'x') && canScrollAxis(el, 'x', 0)) return el;
    }
    return document.querySelector('#stream, .stream, .nav-scroll, .scroll');
  }

  function applyScrollStep(scroller, stepX, stepY) {
    if (!scroller) return;
    scroller.scrollBy({ left: -stepX, top: -stepY, behavior: 'instant' });
  }

  function startInertia(scroller, vx, vy) {
    cancelInertia();
    if (!scroller || Math.hypot(vx, vy) < 0.12) return;
    let curVx = Math.max(-3.2, Math.min(3.2, vx)) * 16;
    let curVy = Math.max(-3.2, Math.min(3.2, vy)) * 16;

    function tick() {
      if (!scroller.isConnected || Math.hypot(curVx, curVy) < 0.4) {
        rafInertia = 0;
        return;
      }
      applyScrollStep(scroller, curVx, curVy);
      curVx *= 0.92;
      curVy *= 0.92;
      rafInertia = requestAnimationFrame(tick);
    }
    rafInertia = requestAnimationFrame(tick);
  }

  window.addEventListener(
    'pointerdown',
    function (e) {
      if (state.rot === 'off' || !isPluginEnabled()) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const target = e.target && e.target.nodeType === 1 ? e.target : e.target && e.target.parentElement;
      if (!target) return;

      // Auto-hide built-in keyboard when user taps chat stream / header outside composer & keyboard!
      if (
        state.imeOpen &&
        !target.closest(
          '.uu-ime-dock, .uu-remote-bar, .composer, .composer-wrap, [data-key="composer"], .pop-host[data-pop="chat.pop"], input, textarea',
        )
      ) {
        closeImeKeyboard();
      }

      if (target.closest('.uu-ime-rows')) return;
      cancelInertia();
      drag.active = true;
      drag.engaged = false;
      drag.pointerId = e.pointerId;
      drag.startTarget = target;
      drag.scroller = null;
      drag.startX = e.clientX;
      drag.startY = e.clientY;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      drag.lastTs = performance.now();
      drag.vx = 0;
      drag.vy = 0;
    },
    true,
  );

  window.addEventListener(
    'pointermove',
    function (e) {
      if (!drag.active || e.pointerId !== drag.pointerId) return;
      const totalLocal = screenDeltaToLocal(e.clientX - drag.startX, e.clientY - drag.startY);
      if (!drag.engaged) {
        if (Math.hypot(totalLocal.x, totalLocal.y) < 6.5) return;
        drag.scroller = findScrollable(drag.startTarget, totalLocal.x, totalLocal.y);
        if (!drag.scroller) {
          drag.active = false;
          return;
        }
        drag.engaged = true;
        drag.lastX = e.clientX;
        drag.lastY = e.clientY;
        drag.lastTs = performance.now();
        document.documentElement.setAttribute('data-uu-dragging', '1');
        try {
          const sel = window.getSelection && window.getSelection();
          if (sel && sel.removeAllRanges && drag.scroller.tagName !== 'TEXTAREA') sel.removeAllRanges();
        } catch {
          /* ignore */
        }
      }

      const now = performance.now();
      const dt = Math.max(4, now - drag.lastTs);
      const stepLocal = screenDeltaToLocal(e.clientX - drag.lastX, e.clientY - drag.lastY);
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      drag.lastTs = now;
      drag.vx = 0.65 * (stepLocal.x / dt) + 0.35 * drag.vx;
      drag.vy = 0.65 * (stepLocal.y / dt) + 0.35 * drag.vy;

      applyScrollStep(drag.scroller, stepLocal.x, stepLocal.y);
      e.preventDefault();
    },
    { capture: true, passive: false },
  );

  function finishPointer(e) {
    if (!drag.active || (e && drag.pointerId !== null && e.pointerId !== drag.pointerId)) return;
    const wasEngaged = drag.engaged;
    const scroller = drag.scroller;
    const vx = drag.vx;
    const vy = drag.vy;
    drag.active = false;
    drag.engaged = false;
    drag.pointerId = null;
    drag.scroller = null;
    document.documentElement.removeAttribute('data-uu-dragging');

    if (wasEngaged) {
      swallowClickUntil = performance.now() + 260;
      startInertia(scroller, vx, vy);
    }
  }

  window.addEventListener('pointerup', finishPointer, true);
  window.addEventListener('pointercancel', finishPointer, true);

  window.addEventListener(
    'click',
    function (e) {
      if (performance.now() < swallowClickUntil) {
        swallowClickUntil = 0;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // Also open built-in keyboard when tapping an already-focused input!
      if (state.rot !== 'off' && isPluginEnabled()) {
        const t = e.target && e.target.nodeType === 1 ? e.target : null;
        if (t && isEditableTextInput(t)) {
          activeInputEl = t;
          openImeKeyboard(false);
        }
        const sendBtn = t && t.closest ? t.closest('[data-act="send"]') : null;
        if (sendBtn && sendBtn.closest('.composer, .composer-wrap, [data-key="composer"]')) {
          setTimeout(closeImeKeyboard, 60);
        }
      }
      // Auto-close mobile nav drawer after selecting a conversation or route item
      if (state.rot !== 'off' && state.navOpen) {
        const t = e.target && e.target.closest ? e.target : null;
        if (
          t &&
          t.closest('.nav, .v2-sidebar') &&
          t.closest('button, a, [data-act="thread"], [data-act="threadOpen"], .nav-item, .v2-thread-row') &&
          !t.closest('[aria-expanded], summary, [data-act="menu"]')
        ) {
          setTimeout(function () {
            setAppNavOpen(false);
          }, 80);
        }
      }
    },
    true,
  );

  /* Remap mouse wheel axes when rotated 90° */
  window.addEventListener(
    'wheel',
    function (e) {
      if ((state.rot !== 'cw' && state.rot !== 'ccw') || !isPluginEnabled()) return;
      const target = e.target && e.target.nodeType === 1 ? e.target : null;
      const scroller = findScrollable(target, 0, -e.deltaY);
      if (!scroller) return;
      e.preventDefault();
      scroller.scrollBy({ left: e.deltaX, top: e.deltaY, behavior: 'instant' });
    },
    { capture: true, passive: false },
  );

  document.addEventListener(
    'compositionstart',
    function (e) {
      if (state.imeBackend !== 'system' || state.imeLang !== 'zh' || !isEditableTextInput(e.target)) return;
      state.osComposing = true;
      state.osCompText = '';
      state.osEnglishWarn = false;
      state.osEnglishRun = '';
      renderIme();
    },
    true,
  );

  document.addEventListener(
    'compositionupdate',
    function (e) {
      if (state.imeBackend !== 'system' || state.imeLang !== 'zh' || !isEditableTextInput(e.target)) return;
      state.osComposing = true;
      state.osCompText = String(e.data || '');
      renderIme();
    },
    true,
  );

  document.addEventListener(
    'compositionend',
    function (e) {
      if (state.imeBackend !== 'system' || !isEditableTextInput(e.target)) return;
      state.osComposing = false;
      state.osCompText = '';
      state.osEnglishWarn = false;
      state.osEnglishRun = '';
      renderIme();
    },
    true,
  );

  document.addEventListener(
    'input',
    function (e) {
      if (state.imeBackend !== 'system' || state.imeLang !== 'zh' || state.osComposing) return;
      if (!isEditableTextInput(e.target)) return;
      if (Date.now() - systemImeLastLetterAt > 60) return;
      const data = String(e.data || '');
      if (!data || !/[a-z]/i.test(data)) return;
      systemImeLastLetterAt = 0;
      state.osEnglishWarn = true;
      state.osEnglishRun += data;
      renderIme();
    },
    true,
  );

  /* Auto-open Built-in Upright Pinyin Keyboard whenever an editable input is focused in mobile mode! */
  document.addEventListener(
    'focusin',
    function (e) {
      const t = e.target;
      if (!t || !isEditableTextInput(t)) return;
      activeInputEl = t;
      if (state.rot !== 'off' && isPluginEnabled()) {
        openImeKeyboard(false);
      }
    },
    true,
  );

  window.addEventListener('keydown', function (e) {
    if (e.altKey && e.shiftKey && (e.key === 'U' || e.key === 'u')) {
      e.preventDefault();
      setRot(state.rot === 'off' ? state.lastRot || 'cw' : 'off');
    }
  });

  window.addEventListener('message', function (e) {
    const data = e.data;
    if (!data || typeof data !== 'object' || data.type !== 'clowder:uu-remote:set-rot') return;
    if (typeof S === 'object' && S && S.popOn && S.popOn.uuRemote) {
      S.popOn.uuRemote = false;
      if (typeof render === 'function') render(true);
    }
    setRot(data.rot || 'cw');
  });

  window.addEventListener('resize', function () {
    const isPortraitDisplay = window.innerHeight > window.innerWidth * 1.2 && window.innerWidth >= 320;
    if (!isPortraitDisplay) {
      state.manualOffOnPortrait = false;
    }
    if (state.rot === 'off' && isPortraitDisplay && !state.manualOffOnPortrait) {
      setRot('upright');
      return;
    }
    if (state.rot !== 'off') syncAll();
  });

  setInterval(function () {
    if (!isPluginEnabled()) {
      if (pillEl || barEl || imeEl || document.documentElement.hasAttribute('data-uu-mobile')) {
        syncAll();
      }
      return;
    }
    if (!pillEl || !pillEl.isConnected || !barEl || !barEl.isConnected || !imeEl || !imeEl.isConnected) {
      syncAll();
    }
  }, 1500);

  window.__CLOWDER_UU_REMOTE_CONSOLE__ = {
    setRot: setRot,
    openIme: function () {
      openImeKeyboard(true);
    },
    closeIme: closeImeKeyboard,
    getState: function () {
      return Object.assign({}, state);
    },
    refresh: syncAll,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncAll, { once: true });
  } else {
    syncAll();
  }
})();
