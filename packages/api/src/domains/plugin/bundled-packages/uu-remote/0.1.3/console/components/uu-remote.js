/* official.uu-remote — Native Console Portrait Rotation & Finger Drag-Scroll Engine */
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

  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      return {
        lastRot: ['cw', 'ccw', 'upright'].includes(raw.lastRot) ? raw.lastRot : 'cw',
        widthPreset: WIDTH_PRESETS.includes(Number(raw.widthPreset)) ? Number(raw.widthPreset) : 412,
        autoKbdLift: raw.autoKbdLift !== false,
        phrasesOpen: Boolean(raw.phrasesOpen),
      };
    } catch {
      return { lastRot: 'cw', widthPreset: 412, autoKbdLift: true, phrasesOpen: false };
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          lastRot: state.lastRot,
          widthPreset: state.widthPreset,
          autoKbdLift: state.autoKbdLift,
          phrasesOpen: state.phrasesOpen,
        }),
      );
    } catch {
      /* ignore storage quota */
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
    // A native portrait display already gives us the phone aspect.  Keep the
    // native mobile layout, but scale it up instead of rotating it: the Android
    // IME then stays portrait while the UI still fills the phone screen.
    if (window.innerHeight > window.innerWidth * 1.2 && window.innerWidth >= 320) return 'upright';
    return 'off';
  }

  const prefs = loadPrefs();
  const state = {
    rot: initialRot(),
    lastRot: prefs.lastRot,
    widthPreset: prefs.widthPreset,
    autoKbdLift: prefs.autoKbdLift,
    manualKbdLift: false,
    composerFocused: false,
    phrasesOpen: prefs.phrasesOpen,
    navOpen: false,
    panelOpen: false,
    scale: 1,
    draftReadyToSend: false,
    winKbdVisible: false,
    winKbdPinned: false,
    winKbdWarmed: false,
    manualOffOnPortrait: false,
  };
  if (state.rot !== 'off') state.lastRot = state.rot;

  let pillEl = null;
  let barEl = null;
  let scrimEl = null;
  let rafInertia = 0;
  let swallowClickUntil = 0;

  async function callTouchKeyboard(action) {
    if (!isPluginEnabled()) return null;
    try {
      let payload = null;
      if (typeof window.__UU_REMOTE_TOUCH_KBD_HOOK__ === 'function') {
        payload = await window.__UU_REMOTE_TOUCH_KBD_HOOK__(action);
      } else if (typeof api === 'object' && api && typeof api.post === 'function') {
        const res = await api.post(
          '/api/plugins/' + encodeURIComponent(PLUGIN_ID) + '/panel/rpc',
          {},
          { op: 'touch-keyboard', payload: { action: action } },
        );
        payload = res && res.result ? res.result : res;
      } else {
        const resp = await fetch('/api/plugins/' + encodeURIComponent(PLUGIN_ID) + '/panel/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op: 'touch-keyboard', payload: { action: action } }),
        });
        const json = await resp.json().catch(function () {
          return null;
        });
        payload = json && json.result ? json.result : json;
      }
      if (payload && typeof payload.visible === 'boolean') {
        state.winKbdVisible = payload.visible;
        renderBar();
      }
      return payload;
    } catch {
      return null;
    }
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

  function setRot(nextRot) {
    const valid = ['off', 'cw', 'ccw', 'upright'].includes(nextRot) ? nextRot : 'off';
    const wasOn = state.rot !== 'off';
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
      state.winKbdPinned = false;
      setAppNavOpen(false);
      if (wasOn && state.winKbdVisible) {
        void callTouchKeyboard('hide');
      }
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
        /* fall through to DOM setter */
      }
    }
    const ta = document.querySelector('#chat-input, .composer textarea, [data-key="composer"] textarea');
    if (ta) {
      const proto = window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype;
      const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (desc && desc.set) desc.set.call(ta, clean);
      else ta.value = clean;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      state.draftReadyToSend = true;
      renderBar();
    }
  }

  function dismissWinKbdAfterSend() {
    if (state.rot !== 'upright' || state.winKbdPinned) return;
    setTimeout(function () {
      const ta = document.querySelector('#chat-input, .composer textarea, [data-key="composer"] textarea');
      if (ta && document.activeElement === ta) ta.blur();
      state.composerFocused = false;
      syncAll();
      void callTouchKeyboard('hide');
    }, 80);
  }

  function sendNativeComposer() {
    state.draftReadyToSend = false;
    if (typeof A === 'object' && A && typeof A.send === 'function') {
      try {
        A.send({ for: 'chat-input' });
        renderBar();
        dismissWinKbdAfterSend();
        return;
      } catch {
        /* fall through */
      }
    }
    const btn = document.querySelector(
      '[data-key="composer"] [data-act="send"], .composer [data-act="send"], button[aria-label*="发送"], button[aria-label*="Send"]',
    );
    if (btn && !btn.disabled) btn.click();
    renderBar();
    dismissWinKbdAfterSend();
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
        } else if (cmd === 'win-kbd') {
          if (state.winKbdVisible) {
            state.winKbdPinned = false;
            void callTouchKeyboard('hide');
          } else {
            state.winKbdPinned = true;
            const active = document.activeElement;
            if (!isEditableTextInput(active)) {
              const ta = document.querySelector('#chat-input, .composer textarea, [data-key="composer"] textarea');
              if (ta) {
                ta.focus();
                state.composerFocused = true;
              }
            }
            syncAll();
            void callTouchKeyboard('show');
          }
        } else if (cmd === 'kbd') {
          if (state.manualKbdLift || (state.autoKbdLift && state.composerFocused)) {
            state.manualKbdLift = false;
            state.autoKbdLift = false;
          } else {
            state.manualKbdLift = true;
            state.autoKbdLift = true;
          }
          savePrefs();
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
  }

  function hasWorkbenchPanel() {
    return Boolean(document.querySelector('.split.has-panel > .panel, .v2-shell .v2-workbench'));
  }

  function renderBar() {
    if (!barEl) return;
    const kbdOn = state.manualKbdLift || (state.autoKbdLift && state.composerFocused);
    const showPanelBtn = hasWorkbenchPanel();
    let html = '<div class="uu-remote-bar-row"><div class="uu-remote-bar-scroll">';
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="nav" data-on="' +
      (state.navOpen ? '1' : '0') +
      '">☰会话</button>';
    if (state.rot !== 'upright') {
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
      '<button type="button" class="uu-remote-chip" data-uu-cmd="win-kbd" data-on="' +
      (state.winKbdVisible ? '1' : '0') +
      '" title="弹出/收起 Windows 11 触摸键盘（使用电脑原生输入法）">⌨️键盘</button>';
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="kbd" data-on="' +
      (kbdOn ? '1' : '0') +
      '">置顶</button>';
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
      const p = QUICK_PHRASES[i];
      const safe = p.replace(/"/g, '&quot;');
      html +=
        '<button type="button" class="uu-remote-phrase-btn" data-uu-cmd="phrase-fill" data-phrase="' +
        safe +
        '">' +
        safe +
        '</button>';
    }
    html += '</div>';
    barEl.innerHTML = html;
  }

  function teardownDomAndAttrs() {
    const root = document.documentElement;
    root.removeAttribute('data-uu-mobile');
    root.removeAttribute('data-uu-rot');
    root.removeAttribute('data-uu-kbd-lift');
    root.removeAttribute('data-uu-phrases');
    root.removeAttribute('data-uu-panel');
    root.removeAttribute('data-uu-nav-open');
    root.removeAttribute('data-uu-dragging');
    root.style.removeProperty('--uu-vw');
    root.style.removeProperty('--uu-vh');
    root.style.removeProperty('--uu-scale');
    root.style.removeProperty('--uu-chrome-h');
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
      // Match the physical display aspect instead of a fixed 412x845 handset
      // box.  The stage is still a 412-CSS-px mobile layout; scaling it up is
      // geometry, not a rotation, so Android's portrait keyboard remains valid.
      const targetH = nativePortrait
        ? Math.max(480, Math.round(targetW * (H / W)))
        : Math.min(920, Math.max(680, Math.round(targetW * 2.05)));
      scale = nativePortrait
        ? Math.min(W / targetW, H / targetH)
        : Math.min(1, H / targetH, W / targetW);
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

    if (!state.winKbdWarmed) {
      state.winKbdWarmed = true;
      void callTouchKeyboard('status');
    }

    const kbdOn = state.manualKbdLift || (state.autoKbdLift && state.composerFocused);
    if (kbdOn) root.setAttribute('data-uu-kbd-lift', '1');
    else root.removeAttribute('data-uu-kbd-lift');

    if (state.phrasesOpen) root.setAttribute('data-uu-phrases', '1');
    else root.removeAttribute('data-uu-phrases');

    if (state.panelOpen && hasWorkbenchPanel()) root.setAttribute('data-uu-panel', '1');
    else root.removeAttribute('data-uu-panel');

    renderBar();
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
        // In column-reverse (#stream.stick-end), scrollTop is in [-range, 0]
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
    if (startEl.closest('[data-uu-nodrag], input[type="range"]')) return null;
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
      cancelInertia();
      const target = e.target && e.target.nodeType === 1 ? e.target : e.target && e.target.parentElement;
      if (!target) return;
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
      // Auto-dismiss Win11 touch keyboard after clicking native Send button
      if (state.rot === 'upright' && !state.winKbdPinned) {
        const sendBtn = e.target && e.target.closest ? e.target.closest('[data-act="send"]') : null;
        if (sendBtn && sendBtn.closest('.composer, .composer-wrap, [data-key="composer"]')) {
          dismissWinKbdAfterSend();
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

  /* Remap mouse wheel axes when rotated 90° so UU virtual wheel also scrolls in the right direction */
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

  /* Auto-lift composer & auto-pop Windows 11 Touch Keyboard when an input is focused in upright portrait mode */
  document.addEventListener(
    'focusin',
    function (e) {
      const t = e.target;
      if (!t || !t.matches) return;
      const isComposerBox = t.matches('#chat-input, .composer textarea, [data-key="composer"] textarea');
      if (isComposerBox) {
        state.composerFocused = true;
        if (state.rot !== 'off') syncAll();
      }
      if (state.rot === 'upright' && isPluginEnabled() && (isComposerBox || isEditableTextInput(t))) {
        void callTouchKeyboard('show');
      }
    },
    true,
  );

  document.addEventListener(
    'focusout',
    function (e) {
      const t = e.target;
      if (!t || !t.matches) return;
      const wasComposerBox = t.matches('#chat-input, .composer textarea, [data-key="composer"] textarea');
      if (!wasComposerBox && !isEditableTextInput(t)) return;
      setTimeout(function () {
        const active = document.activeElement;
        const stillInComposer =
          active &&
          active.closest &&
          active.closest('.composer-wrap, [data-key="composer"], .pop-host[data-pop="chat.pop"], .uu-remote-bar');
        if (wasComposerBox && !stillInComposer) {
          state.composerFocused = false;
          if (state.rot !== 'off') syncAll();
        }
        if (state.rot === 'upright' && !state.winKbdPinned && !stillInComposer && !isEditableTextInput(active)) {
          void callTouchKeyboard('hide');
        }
      }, 180);
    },
    true,
  );

  /* Escape / Alt+Shift+U quick toggle & Enter-to-send auto-hide */
  window.addEventListener('keydown', function (e) {
    if (e.altKey && e.shiftKey && (e.key === 'U' || e.key === 'u')) {
      e.preventDefault();
      setRot(state.rot === 'off' ? state.lastRot || 'cw' : 'off');
      return;
    }
    if (
      state.rot === 'upright' &&
      !state.winKbdPinned &&
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.isComposing &&
      e.target &&
      e.target.matches &&
      e.target.matches('#chat-input, .composer textarea, [data-key="composer"] textarea')
    ) {
      dismissWinKbdAfterSend();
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
      if (pillEl || barEl || document.documentElement.hasAttribute('data-uu-mobile')) {
        syncAll();
      }
      return;
    }
    if (!pillEl || !pillEl.isConnected || !barEl || !barEl.isConnected) {
      syncAll();
    }
  }, 1500);

  window.__CLOWDER_UU_REMOTE_CONSOLE__ = {
    setRot: setRot,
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
