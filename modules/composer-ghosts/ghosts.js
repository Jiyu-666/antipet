;(() => {
  window.__antipetComposerGhostsCleanup?.();

  const injected = '__ANTIPET_GHOSTS_CONFIG__';
  const { count, placement, motion, size, opacity, snow } = typeof injected === 'string'
    ? { count: 3, placement: 'top-edge', motion: 'calm', size: 22, opacity: 0.92, snow: false }
    : injected;
  const snowEnabled = snow === true;
  const composerSelector = '#antigravity\\.agentSidePanelInputBox, .surface-composer';
  const overlaySelector = '[data-antipet-ghosts="1"]';
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const live = injected.mode === 'live';
  const baseUrl = live ? 'http://127.0.0.1:' + injected.port : '';
  const auth = live ? { 'X-Antipet-Token': injected.uiToken } : {};

  // builtin:pixel-ghost in app/DeskPet.swift.
  const rows = [
    '................',
    '.....KKKKKK.....',
    '...KKWWWWWWKK...',
    '..KWWWWWWWWWWK..',
    '.KWWWWWWWWWWWWK.',
    '.KWWWEWWWWWEWWK.',
    '.KWWWEWWWWWEWWK.',
    '.KWWPWWWWWWPWWK.',
    '.KWWWWWWWWWWWWK.',
    '.KLWWWWWWWWWWLK.',
    '.KLWWWWWWWWWWLK.',
    '.KLLWWWWWWWWLLK.',
    '.KLLWLLWWLLWLLK.',
    '.KLK.KLKKLK.KLK.',
    '..K...K..K...K..',
    '................'
  ];
  const sprite = document.createElementNS(svgNamespace, 'svg');
  sprite.setAttribute('viewBox', '0 0 16 16');
  sprite.setAttribute('shape-rendering', 'crispEdges');
  sprite.setAttribute('focusable', 'false');
  rows.forEach((row, y) => {
    for (const match of row.matchAll(/([KWLPE])\1*/g)) {
      const rect = document.createElementNS(svgNamespace, 'rect');
      rect.setAttribute('x', match.index);
      rect.setAttribute('y', y);
      rect.setAttribute('width', match[0].length);
      rect.setAttribute('height', 1);
      rect.setAttribute('data-pixel', match[1]);
      sprite.append(rect);
    }
  });

  function isSnowActive(track) {
    return snowEnabled || Boolean(track?.composer?.querySelector?.('[data-testid="holiday-snow-overlay"]')
      || document.querySelector?.('[data-testid="holiday-snow-overlay"]'));
  }

  function createOverlay(composer) {
    const overlay = node('nav', 'antipet-composer-ghosts pointer-events-none absolute inset-0');
    if (live) {
      overlay.dataset.mode = 'live';
      overlay.setAttribute('role', 'region');
      overlay.setAttribute('aria-label', 'Antipet 对话幽灵');
    } else if (placement === 'inside') {
      overlay.setAttribute('aria-hidden', 'true');
    }
    overlay.dataset.antipetGhosts = '1';
    overlay.dataset.placement = placement;
    overlay.dataset.motion = motion;
    if (window.getComputedStyle(composer).position === 'static') {
      overlay.dataset.anchor = '1';
    }
    overlay.style.setProperty('--ghost-size', size + 'px');
    overlay.style.setProperty('--ghost-opacity', String(opacity));

    const track = { composer, overlay, ghosts: new Map(), pairs: new Map(), listeners: [], extra: [] };
    if (snowEnabled) {
      const snowLayer = node('div', 'antipet-snow-layer');
      snowLayer.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < 12; i += 1) {
        const flake = node('span', 'antipet-snowflake');
        flake.style.setProperty('--flake-x', ((i * 8.3 + (i % 3) * 2.1) % 96 + 2).toFixed(1) + '%');
        flake.style.setProperty('--flake-size', (2 + (i % 3)) + 'px');
        flake.style.setProperty('--flake-dur', (4.5 + ((i * 1.7) % 5.0)).toFixed(2) + 's');
        flake.style.setProperty('--flake-delay', (-((i * 1.37) % 8.5)).toFixed(2) + 's');
        flake.style.setProperty('--flake-sway', ((i % 2 ? 1 : -1) * (4 + (i % 4) * 2)) + 'px');
        snowLayer.append(flake);
      }
      track.snowLayer = snowLayer;
      overlay.append(snowLayer);
    }
    track.snowActive = isSnowActive(track);
    if (typeof ResizeObserver === 'function') {
      track.resizeObserver = new ResizeObserver(() => {
        track.bounds = undefined;
        track.resized = true;
      });
      track.resizeObserver.observe(overlay);
    }
    listen(track.listeners, composer, 'input', () => typing(track));
    listen(track.listeners, composer, 'keydown', (event) => {
      if (!overlay.contains(event.target) && !event.ctrlKey && !event.metaKey && !event.altKey
          && (event.key?.length === 1 || event.key === 'Backspace' || event.key === 'Delete' || event.isComposing)) {
        typing(track);
      }
    });
    return track;
  }

  const mounted = new Map();
  const listeners = [];
  const cardListeners = [];
  const cardItems = [];
  const hasRaf = typeof window.requestAnimationFrame === 'function';
  const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)');
  const animate = () => hasRaf && motion !== 'still' && !document.hidden && !reduced?.matches;
  const now = () => typeof window.performance?.now === 'function' ? window.performance.now() : Date.now();
  const random = (min, max) => min + Math.random() * (max - min);
  const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
  const overflowSpace = 40; // 30px button + 10px gutter, mirrored by the static layout.
  const auroraColors = ['#e3d7ff', '#f9d5e5', '#c3f1dc', '#c9e6ff', '#ffebc4'];
  const roamStepMs = motion === 'active' ? 100 : 140;
  const glideMs = roamStepMs + 20;
  const restStepMs = 900;
  let raf;
  let frameTimer;
  let lastFrame;
  let pointer;
  let timer;
  let generation = 0;
  let controller;
  let retryTimer;
  let retryDelay = 1500;
  let snapshot;
  let popover;
  let anchor;
  let fadingAnchor;
  let hideTimer;
  let openTimer;
  let cardFadeTimer;
  let avoidClearTimer;
  let activeEditable = null;
  let lastTypedAt = -Infinity;
  const activeDrags = new Set();
  const pendingJumps = new Set();
  const dismissRequests = new Set();
  const interactiveDismissals = new Map();
  const status = {
    needs_input: ['待确认', '?'], error: ['报错', '×'], ready: ['已完成', '✓'],
    running: ['运行中', ''], background: ['挂起', '☾'], idle: ['待机', 'Zz']
  };
  const sidebar = '[data-testid="conversation-row-sidebar"]';
  const selectedRow = sidebar + '[data-selected="true"]';
  const conversationContainer = '[data-cascade-id], [data-conversation-id]';
  const cidPattern = /^[0-9a-f-]{8,64}$/i;
  const validCid = (id) => typeof id === 'string' && cidPattern.test(id);

  function node(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function button(className, text) {
    const el = node('button', className, text);
    el.type = 'button';
    return el;
  }

  function listen(scope, target, type, callback, options) {
    if (typeof target?.addEventListener !== 'function') return;
    target.addEventListener(type, callback, options);
    scope.push(() => target.removeEventListener?.(type, callback, options));
  }

  function unlisten(scope) {
    for (const remove of scope.splice(0)) remove();
  }

  const personalities = {
    ambient: { speed: 15, rest: 0.9, sleepy: true },
    idle: { speed: 12, rest: 0.95, sleepy: true },
    background: { speed: 11, rest: 0.9, sleepy: true, tired: true, shy: true },
    running: { speed: 41, rest: 0.28 },
    ready: { speed: 28, rest: 0.53 },
    needs_input: { speed: 37, rest: 0.64, alert: true },
    error: { speed: 39, rest: 0.61, alert: true }
  };
  const pace = motion === 'active' ? 1.6 : 1;

  function makeGhost(track, key, state) {
    const task = key.startsWith('task:');
    const lane = node('div', 'antipet-ghost-lane' + (key === 'placeholder' ? ' antipet-ghost-placeholder' : ''));
    const interactive = task || placement === 'top-edge' || key === 'placeholder';
    const trigger = interactive ? button('antipet-ghost-btn') : node('div', 'antipet-ghost-body');
    if (!task && interactive) trigger.setAttribute('aria-label', '戳一下幽灵');
    const reaction = node('div', 'antipet-ghost-reaction');
    const bob = node('div', 'antipet-ghost-bob');
    const art = sprite.cloneNode(true);
    const spark = node('span', 'antipet-ghost-spark');
    bob.append(art, spark);
    reaction.append(bob);
    trigger.append(reaction);
    lane.append(trigger);
    const phaseMs = random(0, 18000);
    const ghost = { key, track, lane, trigger, reaction, bob, spark, phaseMs, state, listeners: [], speed: 0, brake: 1, gaze: {} };
    lane.dataset.state = trigger.dataset.state = state;
    if (animate()) {
      lane.dataset.phase = 'enter';
      listen(ghost.listeners, lane, 'animationend', (event) => {
        if (event.target === lane && event.animationName === 'antipet-ghost-enter' && lane.dataset.phase === 'enter') {
          delete lane.dataset.phase;
        }
      });
    }
    lane.style.setProperty('--ghost-delay', -(phaseMs / 1000).toFixed(2) + 's');
    track.ghosts.set(key, ghost);
    track.overlay.append(lane);
    if (task) {
      addCardControls(ghost.listeners, trigger, (focus) => taskCard(ghost, ghost.task, focus), false);
      listen(ghost.listeners, trigger, 'click', () => {
        if (ghost.exitTimer !== undefined || now() < (ghost.suppressClickUntil ?? 0)) return;
        cancelOpen();
        if (anchor === trigger && popover && !popover.hidden) {
          closeCard();
          jump(ghost.task, track.pane);
        } else {
          taskCard(ghost, ghost.task, false);
        }
      });
    } else if (interactive) {
      listen(ghost.listeners, trigger, 'click', () => {
        if (now() < (ghost.suppressClickUntil ?? 0)) return;
        poke(ghost);
      });
    }
    if (interactive) {
      listen(ghost.listeners, trigger, 'mouseenter', () => { shakeOffSnow(ghost); });
      listen(ghost.listeners, trigger, 'pointerdown', (event) => {
        if (event.button === 2) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.button !== 0 || !animate() || ghost.exitTimer !== undefined
            || trigger.disabled || ghost.lane.dataset.dragging === '1') {
          return;
        }
        beginDrag(ghost, event);
      });
      listen(ghost.listeners, trigger, 'contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        suppressCustomContextMenu();
        poke(ghost);
      });
    }
    return ghost;
  }

  function removeCustomContextMenus() {
    (document.getElementById?.('ag-custom-context-menu') ?? document.querySelector?.('#ag-custom-context-menu'))?.remove();
    (document.getElementById?.('ag-custom-context-submenu') ?? document.querySelector?.('#ag-custom-context-submenu'))?.remove();
  }

  function suppressCustomContextMenu() {
    removeCustomContextMenus();
    if (typeof queueMicrotask === 'function') queueMicrotask(removeCustomContextMenus);
    else Promise.resolve().then(removeCustomContextMenus);
  }

  function setSnowHat(ghost, active) {
    if (active) {
      if (ghost.lane.dataset.snowHat === '1') return;
      ghost.lane.dataset.snowHat = '1';
      if (!ghost.snowCap) {
        ghost.snowCap = node('span', 'antipet-ghost-snowcap');
        ghost.snowCap.setAttribute('aria-hidden', 'true');
        ghost.bob.append(ghost.snowCap);
      }
    } else {
      delete ghost.lane.dataset.snowHat;
      ghost.snowCap?.remove();
      ghost.snowCap = undefined;
    }
  }

  function shakeOffSnow(ghost) {
    if (ghost.lane.dataset.snowHat !== '1') return false;
    setSnowHat(ghost, false);
    ghost.snowLookUntil = undefined;
    ghost.nextSnowAt = now() + random(10000, 22000);
    clearTimeout(ghost.snowShakeTimer);
    ghost.lane.dataset.snowShake = ghost.lane.dataset.snowShake === '1' ? '2' : '1';
    ghost.snowShakeTimer = setTimeout(() => { delete ghost.lane.dataset.snowShake; }, 420);
    emote(ghost, 'snow', 780);
    return true;
  }

  function createCarrier(ghost) {
    const carrier = node('div', 'antipet-ghost-carrier');
    carrier.dataset.state = ghost.state;
    if (ghost.task?.isBtw) carrier.dataset.btw = '1';
    const carrierSize = ghost.track?.spriteSize || size;
    carrier.style.setProperty('--ghost-size', carrierSize + 'px');
    carrier.style.setProperty('--ghost-opacity', String(opacity));
    carrier.dataset.size = String(carrierSize);
    const reaction = node('div', 'antipet-ghost-reaction');
    const aurora = ghost.reaction.style.getPropertyValue?.('--antipet-ghost-aurora')
      || ghost.reaction.style.get?.('--antipet-ghost-aurora');
    if (aurora) reaction.style.setProperty('--antipet-ghost-aurora', aurora);
    const bob = node('div', 'antipet-ghost-bob');
    bob.append(sprite.cloneNode(true));
    reaction.append(bob);
    carrier.append(reaction);
    if (ghost.badge) {
      const badge = node('span', ghost.badge.className, ghost.badge.textContent);
      carrier.append(badge);
    }
    return carrier;
  }

  function positionCarrier(carrier, x, y, tiltDeg, lookX, lookY) {
    const carrierSize = Number.parseFloat(carrier.dataset.size) || size;
    carrier.style.transform = `translate3d(${(x - carrierSize / 2).toFixed(2)}px, ${(y - carrierSize / 2).toFixed(2)}px, 0) rotate(${tiltDeg.toFixed(1)}deg)`;
    carrier.style.setProperty('--ghost-look-x', String(lookX || 0));
    carrier.style.setProperty('--ghost-look-y', String(lookY || 0));
  }

  function beginDrag(ghost, downEvent) {
    const startX = downEvent.clientX;
    const startY = downEvent.clientY;
    const pointerId = downEvent.pointerId;
    let lastX = startX;
    let curX = startX;
    let curY = startY;
    let active = false;
    let carrier = null;
    let returnRaf;
    let returnTimer;
    const dragScope = [];

    const entry = {
      ghost,
      cancel() {
        unlisten(dragScope);
        if (returnRaf !== undefined) window.cancelAnimationFrame?.(returnRaf);
        if (returnTimer !== undefined) clearTimeout(returnTimer);
        returnRaf = returnTimer = undefined;
        carrier?.remove();
        carrier = null;
        delete ghost.lane.dataset.dragging;
        activeDrags.delete(entry);
      }
    };
    activeDrags.add(entry);

    const matchesPointer = (e) => pointerId === undefined || e.pointerId === undefined || e.pointerId === pointerId;
    const onMove = (event) => {
      if (!matchesPointer(event)) return;
      const dxStart = event.clientX - startX;
      const dyStart = event.clientY - startY;
      if (!active) {
        if (Math.hypot(dxStart, dyStart) < 6) return;
        active = true;
        cancelOpen();
        closeCard(true);
        shakeOffSnow(ghost);
        ghost.lane.dataset.dragging = '1';
        carrier = createCarrier(ghost);
        document.body.append(carrier);
      }
      const vx = event.clientX - lastX;
      const dyMove = event.clientY - curY;
      lastX = event.clientX;
      curX = event.clientX;
      curY = event.clientY;
      positionCarrier(carrier, curX, curY, clamp(vx * 0.9, -18, 18), Math.sign(vx), Math.sign(dyMove));
    };

    const onUp = (event) => {
      if (!matchesPointer(event)) return;
      unlisten(dragScope);
      if (!active) {
        activeDrags.delete(entry);
        return;
      }
      ghost.suppressClickUntil = now() + 350;
      const targetCenter = () => {
        const lr = ghost.lane.getBoundingClientRect?.();
        if (lr && lr.width > 0 && lr.height > 0) {
          return { x: lr.left + lr.width / 2, y: lr.top + lr.height / 2 };
        }
        const or = ghost.track?.overlay.getBoundingClientRect?.();
        return {
          x: (or?.left ?? 0) + (ghost.x ?? (or?.width ?? 100) / 2),
          y: (or?.top ?? 0) + (or?.height ?? 22) / 2
        };
      };
      const dest = targetCenter();
      const dist = Math.hypot(dest.x - curX, dest.y - curY);
      const override = ghost.nextReturnMode ?? window.__antipetGhostReturnMode;
      ghost.nextReturnMode = undefined;
      const mode = override === 'fly' || override === 'fade'
        ? override
        : (Math.random() < (dist <= 300 ? 0.65 : 0.4) ? 'fly' : 'fade');

      if (mode === 'fade' || !animate()) {
        carrier.dataset.phase = 'teleport-out';
        const outEmote = node('span', 'antipet-ghost-emote');
        outEmote.dataset.kind = ghost.track?.snowActive ? 'snow' : 'sparkle';
        outEmote.setAttribute('aria-hidden', 'true');
        carrier.append(outEmote);
        returnTimer = setTimeout(() => {
          returnTimer = undefined;
          carrier?.remove();
          carrier = null;
          delete ghost.lane.dataset.dragging;
          activeDrags.delete(entry);
          if (ghost.lane.isConnected && ghost.exitTimer === undefined) {
            ghost.lane.dataset.phase = 'enter';
            const retEmote = personalities[ghost.state]?.shy ? 'blush' : (Math.random() < 0.5 ? 'heart' : 'sparkle');
            emote(ghost, retEmote, 650);
          }
        }, 280);
        return;
      }

      const startFlyX = curX;
      const startFlyY = curY;
      const duration = clamp(dist * 2.2, 580, 1150);
      const arcLift = Math.min(70, Math.max(24, dist * 0.22));
      const startedAt = now();
      const stepFly = (ts) => {
        returnRaf = undefined;
        if (!activeDrags.has(entry) || !ghost.lane.isConnected || ghost.exitTimer !== undefined) {
          entry.cancel();
          return;
        }
        const t = clamp(((Number.isFinite(ts) ? ts : now()) - startedAt) / duration, 0, 1);
        const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        const liveDest = targetCenter();
        const ctrlX = (startFlyX + liveDest.x) / 2;
        const ctrlY = Math.min(startFlyY, liveDest.y) - arcLift;
        const oneMinus = 1 - ease;
        const bx = oneMinus * oneMinus * startFlyX + 2 * oneMinus * ease * ctrlX + ease * ease * liveDest.x;
        const by = oneMinus * oneMinus * startFlyY + 2 * oneMinus * ease * ctrlY + ease * ease * liveDest.y
          - Math.sin(t * Math.PI * 3) * 2.5 * (1 - t);
        const tilt = clamp((liveDest.x - bx) * 0.08, -14, 14) * (1 - t);
        positionCarrier(carrier, bx, by, tilt, Math.sign(liveDest.x - bx), Math.sign(liveDest.y - by));
        if (t < 1) {
          returnRaf = window.requestAnimationFrame(stepFly);
        } else {
          carrier?.remove();
          carrier = null;
          delete ghost.lane.dataset.dragging;
          activeDrags.delete(entry);
          clearTimeout(ghost.pokeTimer);
          ghost.lane.dataset.poke = ghost.lane.dataset.poke === '1' ? '2' : '1';
          ghost.pokeTimer = setTimeout(() => { delete ghost.lane.dataset.poke; }, 650);
          emote(ghost, personalities[ghost.state]?.shy ? 'blush' : 'sparkle', 650);
        }
      };
      returnRaf = window.requestAnimationFrame(stepFly);
    };

    listen(dragScope, document, 'pointermove', onMove, { passive: true });
    listen(dragScope, document, 'pointerup', onUp);
    listen(dragScope, document, 'pointercancel', onUp);
  }

  function clearEmote(ghost) {
    clearTimeout(ghost.emoteTimer);
    ghost.emote?.remove();
    ghost.emote = undefined;
  }

  function emote(ghost, kind, duration) {
    clearEmote(ghost);
    const el = node('span', 'antipet-ghost-emote');
    el.dataset.kind = kind;
    el.setAttribute('aria-hidden', 'true');
    ghost.emote = el;
    ghost.trigger.append(el);
    ghost.emoteTimer = setTimeout(() => clearEmote(ghost), duration);
  }

  function poke(ghost) {
    if (!hasRaf || document.hidden || ghost.exitTimer !== undefined) return;
    clearTimeout(ghost.pokeTimer);
    // Alternate identical keyframes so fast repeat pokes restart the reaction.
    ghost.lane.dataset.poke = ghost.lane.dataset.poke === '1' ? '2' : '1';
    if (!shakeOffSnow(ghost)) {
      const kind = personalities[ghost.state]?.shy
        ? (Math.random() < 0.7 ? 'blush' : 'heart')
        : ghost.track?.snowActive
          ? (Math.random() < 0.4 ? 'heart' : Math.random() < 0.5 ? 'sparkle' : 'snow')
          : (Math.random() < 0.65 ? 'heart' : 'sparkle');
      emote(ghost, kind, 650);
    }
    ghost.pokeTimer = setTimeout(() => { delete ghost.lane.dataset.poke; }, 650);
  }

  function typing(track) {
    if (!hasRaf) return;
    track.overlay.dataset.typing = '1';
    const time = now();
    if (time >= (track.nextTypingPulse ?? 0)) {
      track.overlay.dataset.typingPulse = track.overlay.dataset.typingPulse === '1' ? '2' : '1';
      track.nextTypingPulse = time + (motion === 'active' ? 280 : 420);
    }
    clearTimeout(track.typingTimer);
    for (const ghost of track.ghosts.values()) eyes(ghost, 0, 1);
    wakeFrames();
    track.typingTimer = setTimeout(() => {
      delete track.overlay.dataset.typing;
      delete track.overlay.dataset.typingPulse;
      for (const ghost of track.ghosts.values()) eyes(ghost, 0, 0);
    }, 2000);
  }

  function eyes(ghost, x, y, closed = false) {
    const p = personalities[ghost.state];
    const scale = closed ? 0.1
      : p.tired ? (ghost.lane.dataset.hovered === '1' ? 0.62 : 0.42)
      : p.sleepy ? 0.55 : 1;
    for (const [name, value] of [['look-x', x], ['look-y', y], ['eye-scale-y', scale]]) {
      if (ghost.gaze[name] === value) continue;
      ghost.gaze[name] = value;
      ghost.lane.style.setProperty('--ghost-' + name, String(value));
    }
  }

  function removeGhost(track, ghost) {
    for (const entry of [...activeDrags]) {
      if (entry.ghost === ghost) entry.cancel();
    }
    clearTimeout(ghost.exitTimer);
    clearTimeout(ghost.pokeTimer);
    clearTimeout(ghost.snowShakeTimer);
    clearEmote(ghost);
    ghost.snowCap?.remove();
    ghost.snowCap = undefined;
    unlisten(ghost.listeners);
    ghost.lane.remove();
    track.ghosts.delete(ghost.key);
    for (const [key, pair] of track.pairs) {
      if (pair.a === ghost || pair.b === ghost) track.pairs.delete(key);
    }
  }

  function exitGhost(track, ghost, kind) {
    if (ghost.exitTimer !== undefined) return;
    for (const entry of [...activeDrags]) {
      if (entry.ghost === ghost) entry.cancel();
    }
    if (anchor === ghost.trigger) closeCard();
    if (!animate()) {
      removeGhost(track, ghost);
      return;
    }
    if (document.activeElement === ghost.trigger) ghost.trigger.blur?.();
    ghost.trigger.disabled = true;
    ghost.lane.setAttribute('aria-hidden', 'true');
    ghost.lane.dataset.phase = kind;
    const duration = kind === 'hop' ? 420 : 340;
    if (kind === 'hop') emote(ghost, 'sparkle', duration);
    ghost.exitTimer = setTimeout(() => removeGhost(track, ghost), duration);
  }

  function revive(ghost) {
    clearTimeout(ghost.exitTimer);
    ghost.exitTimer = undefined;
    ghost.trigger.disabled = false;
    ghost.lane.removeAttribute?.('aria-hidden');
    delete ghost.lane.dataset.phase;
    clearEmote(ghost);
  }

  function layoutTrack(track) {
    track.active = [...track.ghosts.values()].filter((ghost) => ghost.exitTimer === undefined);
    track.overlay.style.setProperty('--ghost-count', String(track.active.length || 1));
    track.active.forEach((ghost, index) => {
      ghost.slot = (index + 1) / (track.active.length + 1);
      ghost.lane.style.setProperty('--ghost-slot', String(ghost.slot));
      if (!animate() || ghost.x === undefined) eyes(ghost, 0, track.overlay.dataset.typing ? 1 : 0);
    });
    updateFrames();
  }

  function trackBounds(track, time) {
    if (track.bounds && time !== undefined && time - track.boundsAt < 350) return track.bounds;
    const box = track.overlay.getBoundingClientRect?.();
    if (!box?.width) {
      track.bounds = undefined;
      return;
    }
    track.bounds = { box, width: Math.max(1, box.width - (track.overflow ? overflowSpace : 0)) };
    track.boundsAt = time ?? now();
    return track.bounds;
  }

  function invalidateBounds() {
    for (const track of mounted.values()) {
      track.bounds = undefined;
      track.resized = true;
    }
  }

  // Keep the 1D track in order when ghosts meet. At the edges or near the pointer,
  // the other ghost gets more of the correction so a braked ghost stays clickable.
  function separate(ghosts, gap, left, right) {
    for (let pass = 0; pass < ghosts.length; pass++) {
      for (let i = 1; i < ghosts.length; i++) {
        const a = ghosts[i - 1];
        const b = ghosts[i];
        const overlap = gap - (b.x - a.x);
        if (overlap <= 0) continue;
        const weight = (ghost) => 0.05 + ghost.brake * (personalities[ghost.state].alert ? 0.25 : 1);
        const share = weight(a) / (weight(a) + weight(b));
        const moveA = clamp(overlap * share, Math.max(0, overlap - (right - b.x)), a.x - left);
        a.x -= moveA;
        b.x = Math.min(right, b.x + overlap - moveA);
      }
    }
    // Finish dense layouts with a bounded pass so the sprites always fit.
    for (let i = ghosts.length - 2; i >= 0; i--) ghosts[i].x = Math.min(ghosts[i].x, ghosts[i + 1].x - gap);
    for (let i = 0; i < ghosts.length; i++) ghosts[i].x = Math.max(ghosts[i].x, left + i * gap);
  }

  function encounters(track, ghosts, gap, left, right, time) {
    for (let i = 1; i < ghosts.length; i++) {
      const a = ghosts[i - 1];
      const b = ghosts[i];
      const key = [a.key, b.key].sort().join('|');
      if (b.x - a.x > gap + 7 || a.brake < 0.5 || b.brake < 0.5
          || a.encounterUntil > time || b.encounterUntil > time || track.pairs.get(key)?.until > time
          || a.speed <= b.speed + 3) continue;
      track.pairs.set(key, { a, b, until: time + (motion === 'active' ? 6600 : 7400) });
      for (const [ghost, direction] of [[a, 1], [b, -1]]) {
        ghost.encounterUntil = time + 550;
        ghost.encounterLook = direction;
        ghost.speed = 0;
        if (!personalities[ghost.state].alert) {
          ghost.target = clamp(ghost.x - direction * random(45, 100), left, right);
          ghost.restUntil = ghost.encounterUntil;
        }
        emote(ghost, i % 2 ? 'heart' : 'sparkle', 740);
      }
    }
  }

  function moveTrack(track, { box, width }, time, dt) {
    const ghosts = track.active;
    ghosts.sort((a, b) => (a.x ?? a.slot * width) - (b.x ?? b.slot * width));
    const alertIndices = ghosts.flatMap((ghost, i) => personalities[ghost.state].alert ? [i] : []);
    const spriteSize = Math.min(size, width / (ghosts.length * 1.25));
    const gap = spriteSize * 1.25;
    const left = spriteSize / 2;
    const right = width - gap / 2;
    if (track.spriteSize !== spriteSize) {
      track.spriteSize = spriteSize;
      track.overlay.style.setProperty('--ghost-width', spriteSize + 'px');
    }
    if (!track.overlay.dataset.roaming) track.overlay.dataset.roaming = '1';
    for (const ghost of ghosts) {
      ghost.x = clamp(ghost.x ?? ghost.slot * width, left, right);
      ghost.blinkAt ??= time + random(3200, 6500);
    }
    const alertTargets = new Map();
    if (alertIndices.length) {
      const firstAlert = alertIndices[0];
      const lastAlert = alertIndices.at(-1);
      const halfSpan = (lastAlert - firstAlert) * gap / 2;
      const bandInset = Math.min(8, width * 0.04);
      const halfBand = Math.max(width * 0.18 - bandInset, halfSpan);
      // Widen the band to fit the alerts while reserving slots for their neighbors.
      const minAlertX = left + firstAlert * gap;
      const maxAlertX = right - (ghosts.length - 1 - lastAlert) * gap;
      const center = clamp(width / 2, minAlertX + halfSpan, maxAlertX - halfSpan);
      const bandLeft = Math.max(minAlertX, center - halfBand);
      const bandRight = Math.min(maxAlertX, center + halfBand);
      let previousIndex = firstAlert;
      let previousTarget = bandLeft;
      for (const i of alertIndices) {
        const ideal = center + (i - (firstAlert + lastAlert) / 2) * (gap + 9) + Math.sin(time / 1600) * 9;
        const minTarget = previousTarget + (i - previousIndex) * gap;
        const maxTarget = bandRight - (lastAlert - i) * gap;
        const target = clamp(ideal, minTarget, maxTarget);
        alertTargets.set(ghosts[i], target);
        previousIndex = i;
        previousTarget = target;
      }
    }
    const typingNow = track.overlay.dataset.typing === '1';
    const workingNow = track.overlay.dataset.state === 'working';
    const hasAvoid = track.avoidX !== undefined && track.avoidX >= 0 && track.avoidX <= width;
    const avoidMin = hasAvoid ? track.avoidX - 46 : 0;
    const avoidMax = hasAvoid ? track.avoidX + 46 : 0;
    const inAvoidZone = (x) => hasAvoid && x >= avoidMin && x <= avoidMax;
    const centerY = placement === 'inside' ? box.top + box.height / 2 : box.bottom - 5 - spriteSize / 2;
    const pointerNear = Boolean(pointer
      && pointer.x >= box.left - 48 && pointer.x <= box.left + width + 48
      && Math.abs(pointer.y - centerY) <= 56);
    let interactive = pointerNear;
    let moving = false;
    let nextWake = restStepMs;

    for (const [index, ghost] of ghosts.entries()) {
      const personality = personalities[ghost.state];
      const dx = pointer ? pointer.x - (box.left + ghost.x) : 0;
      const dy = pointer ? pointer.y - centerY : 0;
      const distance = pointer ? Math.hypot(dx, dy) : Infinity;
      const hovered = distance <= spriteSize / 2 + 3;
      const shyNear = Boolean(personality.shy && !hovered && distance < 56);
      if (hovered && !ghost.wasHovered) {
        shakeOffSnow(ghost);
        if (personality.shy && time >= (ghost.nextBlushAt ?? 0)) {
          emote(ghost, 'blush', 760);
          ghost.nextBlushAt = time + 6000;
        }
      }
      ghost.wasHovered = hovered;
      ghost.shyNear = shyNear;
      ghost.shyDx = dx;
      const stopDistance = spriteSize / 2 + 5;
      const brake = anchor === ghost.trigger ? 0 : clamp((distance - stopDistance) / (36 - stopDistance), 0, 1);
      ghost.brake += (brake - ghost.brake) * Math.min(1, dt * 16);
      if (hovered) {
        if (!ghost.lane.dataset.hovered) ghost.lane.dataset.hovered = '1';
      } else if (ghost.lane.dataset.hovered) delete ghost.lane.dataset.hovered;
      if (shyNear) {
        if (!ghost.lane.dataset.shy) ghost.lane.dataset.shy = '1';
      } else if (ghost.lane.dataset.shy) delete ghost.lane.dataset.shy;
      const meeting = ghost.encounterUntil > time;
      if (personality.alert) ghost.target = alertTargets.get(ghost);
      else if (!meeting) {
        const remaining = (ghost.target ?? ghost.x) - ghost.x;
        const direction = Math.sign(remaining);
        const neighbor = direction && ghosts[index + direction];
        const blocked = neighbor && Math.abs(neighbor.x - ghost.x) <= gap + 1;
        if (blocked && ghost.brake > 0.9) ghost.blockedSince ??= time;
        else ghost.blockedSince = undefined;
        if (blocked && time - ghost.blockedSince > 650) {
          ghost.target = clamp(ghost.x - direction * random(45, 100), left, right);
          ghost.blockedSince = undefined;
        } else if (ghost.target !== undefined && Math.abs(remaining) < 1.2) {
          ghost.target = undefined;
          ghost.restUntil = time + (Math.random() < personality.rest ? random(1200, 3500) : 0);
        }
        if (hasAvoid && ghost.brake > 0.5 && anchor !== ghost.trigger
            && (inAvoidZone(ghost.x) || (ghost.target !== undefined && inAvoidZone(ghost.target)))) {
          const leftRoom = avoidMin - left;
          const rightRoom = right - avoidMax;
          const goLeft = ghost.x <= track.avoidX ? leftRoom >= 12 : rightRoom < 12 && leftRoom >= 12;
          if (goLeft) {
            ghost.target = clamp(avoidMin - random(8, 28), left, avoidMin);
            ghost.restUntil = undefined;
          } else if (rightRoom >= 12) {
            ghost.target = clamp(avoidMax + random(8, 28), avoidMax, right);
            ghost.restUntil = undefined;
          }
        }
        if (ghost.target === undefined && !(ghost.restUntil > time)) {
          const half = (left + right) / 2;
          let nextTarget = ghost.x < half ? random(half, right) : random(left, half);
          if (hasAvoid && inAvoidZone(nextTarget)) {
            const leftRoom = avoidMin - left;
            const rightRoom = right - avoidMax;
            if (leftRoom >= 12 && (rightRoom < 12 || (ghost.x <= track.avoidX && leftRoom >= rightRoom))) {
              nextTarget = random(left, avoidMin);
            } else if (rightRoom >= 12) {
              nextTarget = random(avoidMax, right);
            }
          }
          ghost.target = nextTarget;
        }
      }
      if (track.snowActive && ghost.exitTimer === undefined && ghost.lane.dataset.dragging !== '1') {
        ghost.nextSnowAt ??= time + random(10000, 22000);
        if (ghost.lane.dataset.snowHat !== '1' && time >= ghost.nextSnowAt) {
          setSnowHat(ghost, true);
          emote(ghost, 'snow', 780);
          ghost.snowLookUntil = time + 900;
          ghost.nextSnowAt = time + random(10000, 22000);
        }
      }
      if (personality.tired && ghost.exitTimer === undefined && ghost.lane.dataset.dragging !== '1') {
        ghost.nextZzzAt ??= time + random(9000, 18000);
        if (!hovered && !shyNear && !typingNow && Math.abs(ghost.speed) < 1 && !ghost.emote && time >= ghost.nextZzzAt) {
          emote(ghost, 'zzz', 1100);
          ghost.nextZzzAt = time + random(14000, 26000);
        }
      }
      const target = clamp(ghost.target ?? ghost.x, left, right);
      const speed = meeting ? 0 : clamp((target - ghost.x) * 2.4, -personality.speed * pace, personality.speed * pace);
      const targetSpeed = speed * ghost.brake;
      const prevSpeed = ghost.speed;
      const physicsDt = brake < 0.99 || Math.abs(prevSpeed) < 0.35 ? Math.min(dt, 0.032) : dt;
      const damp = 1 - Math.exp(-(brake === 0 ? 20 : 6) * physicsDt);
      ghost.speed += (targetSpeed - ghost.speed) * damp;
      if (Math.abs(targetSpeed) < 0.25 && Math.abs(ghost.speed) < 0.35) ghost.speed = 0;
      ghost.x = clamp(ghost.x + 0.5 * (prevSpeed + ghost.speed) * physicsDt, left, right);
      const blinkDur = personality.tired ? 210 : 120;
      if (time >= ghost.blinkAt + blinkDur) {
        ghost.blinkAt = time + (personality.tired ? random(2600, 5200) : random(3200, 6500));
      }
      const blink = time >= ghost.blinkAt && time < ghost.blinkAt + blinkDur;
      if (blink) nextWake = Math.min(nextWake, Math.max(16, ghost.blinkAt + blinkDur - time));
      else nextWake = Math.min(nextWake, Math.max(16, ghost.blinkAt - time));
      if (ghost.restUntil > time) nextWake = Math.min(nextWake, Math.max(16, ghost.restUntil - time));
      if (ghost.snowLookUntil > time) nextWake = Math.min(nextWake, Math.max(16, ghost.snowLookUntil - time));
      if (meeting) {
        moving = true;
        nextWake = Math.min(nextWake, Math.max(16, ghost.encounterUntil - time));
      }
      if (Math.abs(ghost.speed) > 0.35 || personality.alert) {
        moving = true;
        if (anchor === ghost.trigger) interactive = true;
      }
      const lookY = ghost.snowLookUntil > time ? -1
        : shyNear ? 1
        : typingNow ? 1
        : distance < 36 ? Math.sign(Math.trunc(dy / 5)) : 0;
      const lookX = shyNear ? (dx === 0 ? 0 : -Math.sign(dx))
        : distance < 36 ? Math.sign(Math.trunc(dx / 3))
        : meeting ? ghost.encounterLook
        : Math.abs(ghost.speed) > 2 ? Math.sign(ghost.speed) : 0;
      eyes(ghost, lookX, lookY, blink);
    }
    separate(ghosts, gap, left, right);
    encounters(track, ghosts, gap, left, right, time);
    let anchorMoved = false;
    let newlyPositioned = false;
    const resized = Boolean(track.resized);
    track.resized = false;
    const glideSec = glideMs / 1000;
    for (const [index, ghost] of ghosts.entries()) {
      const wasPositioned = ghost.lane.dataset.positioned === '1';
      if (!wasPositioned) {
        ghost.lane.dataset.positioned = '1';
        newlyPositioned = true;
      }
      const isAlert = Boolean(personalities[ghost.state].alert);
      const isAmbient = ghost.state === 'ambient' || ghost.key === 'placeholder';
      const ghostMoving = Math.abs(ghost.speed) > 0.35 || isAlert;
      const shouldGlide = !interactive && !resized && wasPositioned && ghostMoving && !(ghost.encounterUntil > time);
      if (shouldGlide) {
        if (!ghost.lane.dataset.gliding) ghost.lane.dataset.gliding = '1';
      } else if (ghost.lane.dataset.gliding) {
        delete ghost.lane.dataset.gliding;
      }
      const xCss = ghost.x.toFixed(2) + 'px';
      if (ghost.lastX !== xCss) {
        ghost.lastX = xCss;
        ghost.lane.style.setProperty('--ghost-x', xCss);
        if (anchor === ghost.trigger) anchorMoved = true;
      }
      // Forward-predict visual transform by glideMs so compositor-thread 60fps linear
      // transitions track physics velocity 1:1 with zero lag or mouse-handoff pop.
      let renderX = ghost.x;
      if (shouldGlide && Math.abs(ghost.speed) > 0.35) {
        let minX = left;
        let maxX = right;
        if (index > 0) {
          const prev = ghosts[index - 1];
          const spare = Math.max(0, ghost.x - prev.x - gap);
          minX = Math.max(minX, ghost.x - (prev.speed > 0 ? spare / 2 : spare));
        }
        if (index < ghosts.length - 1) {
          const next = ghosts[index + 1];
          const spare = Math.max(0, next.x - ghost.x - gap);
          maxX = Math.min(maxX, ghost.x + (next.speed < 0 ? spare / 2 : spare));
        }
        let targetX = ghost.x + ghost.speed * glideSec;
        if (!isAlert && ghost.target !== undefined) {
          targetX = ghost.speed > 0 ? Math.min(targetX, ghost.target) : Math.max(targetX, ghost.target);
        }
        renderX = clamp(targetX, minX, maxX);
      }
      // Unified bob, alert tilt, aurora palette, and spark (compositor-accelerated).
      const renderTime = shouldGlide ? time + glideMs : time;
      const basePeriod = ghost.state === 'running' ? 3800
        : ghost.state === 'ready' ? 4100
        : ghost.state === 'background' ? 7400 : 5200;
      const period = motion === 'active' ? basePeriod * 0.75 : basePeriod;
      const phase = ((renderTime + ghost.phaseMs) % period) / period;
      let bobPx = 0;
      let tiltDeg = 0;
      if (isAlert) {
        if (phase < 0.13) {
          const k = phase / 0.13;
          bobPx = -3 * k;
          tiltDeg = -5 * k;
        } else if (phase < 0.24) {
          const k = (phase - 0.13) / 0.11;
          bobPx = -3 + 2 * k;
          tiltDeg = -5 + 9 * k;
        } else if (phase < 0.36) {
          const k = (phase - 0.24) / 0.12;
          bobPx = -1 * (1 - k);
          tiltDeg = 4 * (1 - k);
        }
      } else if (personalities[ghost.state]?.tired) {
        const rawBob = 0.5 * (1 - Math.cos(2 * Math.PI * phase)) * 1.5;
        bobPx = interactive || shouldGlide ? rawBob : Math.round(rawBob * 2) / 2;
        tiltDeg = ghost.shyNear
          ? (ghost.shyDx >= 0 ? -4.5 : 4.5)
          : Math.sin(2 * Math.PI * phase) * 1.4;
      } else {
        const amp = ghost.state === 'ready' || (workingNow && isAmbient) ? -3 : -2;
        const rawBob = 0.5 * (1 - Math.cos(2 * Math.PI * phase)) * amp;
        bobPx = interactive || shouldGlide ? rawBob : Math.round(rawBob);
      }
      const tx = (renderX - spriteSize / 2).toFixed(2);
      const tf = Math.abs(tiltDeg) >= 0.05
        ? `translate3d(${tx}px, ${bobPx.toFixed(2)}px, 0) rotate(${tiltDeg.toFixed(1)}deg)`
        : `translate3d(${tx}px, ${bobPx.toFixed(2)}px, 0)`;
      if (ghost.lastTf !== tf) {
        ghost.lastTf = tf;
        ghost.lane.style.transform = tf;
      }
      if (isAmbient) {
        const auroraIdx = Math.floor(((time + ghost.phaseMs) % 28000) / 5600);
        if (ghost.lastAurora !== auroraIdx) {
          ghost.lastAurora = auroraIdx;
          ghost.reaction.style.setProperty('--antipet-ghost-aurora', auroraColors[auroraIdx]);
        }
      }
      const sparkOn = ghost.state === 'running' || (workingNow && isAmbient);
      if (sparkOn) {
        const sp = ((time + ghost.phaseMs) % 4800) / 4800;
        const tri = sp < 0.5 ? sp * 2 : (1 - sp) * 2;
        const step = Math.round(tri * 3);
        if (ghost.lastSpark !== step) {
          ghost.lastSpark = step;
          ghost.spark.style.opacity = (0.25 + step * 0.18).toFixed(2);
          ghost.spark.style.transform = step ? `translateY(${(-step * 0.67).toFixed(1)}px)` : 'none';
        }
      } else if (ghost.lastSpark !== -1) {
        ghost.lastSpark = -1;
        ghost.spark.style.opacity = '';
        ghost.spark.style.transform = '';
      }
    }
    return { anchorMoved, interactive, moving, newlyPositioned, nextWake };
  }

  function frame(timestamp) {
    raf = undefined;
    if (!animate() || window.__antipetComposerGhostsCleanup !== cleanup) return;
    const time = Number.isFinite(timestamp) ? timestamp : now();
    const dt = lastFrame === undefined ? 1 / 60 : clamp((time - lastFrame) / 1000, 0, 0.25);
    lastFrame = time;
    // Read geometry for all panes before writing positions to any of them.
    const tracks = [...mounted.values()].filter((track) => track.active?.length);
    const bounds = tracks.map((track) => trackBounds(track, time));
    let anchorMoved = false;
    let interactive = false;
    let moving = false;
    let newlyPositioned = false;
    let nextWake = restStepMs;
    tracks.forEach((track, i) => {
      if (!bounds[i]) return;
      const step = moveTrack(track, bounds[i], time, dt);
      if (step.anchorMoved) anchorMoved = true;
      if (step.interactive) interactive = true;
      if (step.moving) moving = true;
      if (step.newlyPositioned) newlyPositioned = true;
      if (step.nextWake < nextWake) nextWake = step.nextWake;
    });
    if (anchorMoved) placeCard();
    const delay = interactive || (newlyPositioned && moving) ? 0
      : moving ? Math.min(roamStepMs, nextWake) : Math.min(restStepMs, nextWake);
    updateFrames(delay);
  }

  function stopFrames() {
    if (raf !== undefined) window.cancelAnimationFrame?.(raf);
    if (frameTimer !== undefined) clearTimeout(frameTimer);
    raf = frameTimer = lastFrame = undefined;
  }

  function updateFrames(delay = 0) {
    if (animate() && [...mounted.values()].some((track) => track.active?.length)) {
      if (raf !== undefined || frameTimer !== undefined) return;
      if (delay <= 16 || lastFrame === undefined) {
        raf = window.requestAnimationFrame(frame);
      } else {
        frameTimer = setTimeout(() => {
          frameTimer = undefined;
          if (animate() && [...mounted.values()].some((track) => track.active?.length) && raf === undefined) {
            frame(now());
          }
        }, Math.round(delay));
      }
    } else {
      stopFrames();
    }
  }

  function wakeFrames() {
    if (!animate() || raf !== undefined) return;
    if (frameTimer !== undefined) {
      clearTimeout(frameTimer);
      frameTimer = undefined;
    }
    updateFrames(0);
  }

  function syncMotion() {
    if (document.hidden) {
      pointer = undefined;
      stopFrames();
      return;
    }
    if (motion === 'still' || reduced?.matches) {
      pointer = undefined;
      for (const entry of [...activeDrags]) entry.cancel();
      if (fadingAnchor) hideCard();
      for (const track of mounted.values()) {
        delete track.overlay.dataset.roaming;
        for (const ghost of [...track.ghosts.values()]) {
          if (ghost.exitTimer !== undefined) removeGhost(track, ghost);
          else {
            ghost.x = ghost.target = ghost.blinkAt = ghost.snowLookUntil = ghost.nextSnowAt = undefined;
            ghost.speed = 0;
            ghost.brake = 1;
            ghost.lastX = ghost.lastTf = ghost.lastSpark = undefined;
            ghost.lane.style.transform = '';
            ghost.spark.style.opacity = '';
            ghost.spark.style.transform = '';
            setSnowHat(ghost, false);
            clearTimeout(ghost.snowShakeTimer);
            delete ghost.lane.dataset.snowShake;
            delete ghost.lane.dataset.phase;
            delete ghost.lane.dataset.hovered;
            delete ghost.lane.dataset.shy;
            delete ghost.lane.dataset.gliding;
            delete ghost.lane.dataset.positioned;
          }
        }
        layoutTrack(track);
      }
    }
    updateFrames();
  }

  function unmountTrack(track) {
    if (anchor && track.overlay.contains(anchor)) closeCard(true);
    if (fadingAnchor && track.overlay.contains(fadingAnchor)) closeCard(true);
    clearTimeout(track.typingTimer);
    track.resizeObserver?.disconnect();
    unlisten(track.listeners);
    unlisten(track.overflowListeners ?? []);
    for (const ghost of track.ghosts.values()) removeGhost(track, ghost);
    track.overlay.remove();
  }

  function cancelOpen() {
    clearTimeout(openTimer);
    openTimer = undefined;
  }

  function hideCard() {
    clearTimeout(cardFadeTimer);
    fadingAnchor = undefined;
    if (!popover) return;
    popover.hidden = true;
    delete popover.dataset.phase;
    unlisten(cardItems);
  }

  function closeCard(immediate = false) {
    cancelOpen();
    clearTimeout(hideTimer);
    if (immediate || !animate()) hideCard();
    else if (anchor) {
      fadingAnchor = anchor;
      popover.dataset.phase = 'exit';
      popover.inert = true;
      cardFadeTimer = setTimeout(hideCard, 180);
    }
    const hadAnchor = Boolean(anchor);
    anchor?.setAttribute('aria-expanded', 'false');
    anchor = undefined;
    if (hadAnchor) wakeFrames();
  }

  function scheduleClose() {
    if (!anchor) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!popover?.contains(document.activeElement)) closeCard();
    }, 140);
  }

  function findEditable(target) {
    let el = target?.nodeType === 3 ? target.parentElement : target;
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.matches?.('.antipet-composer-ghosts, .antipet-ghost-popover, .antipet-ghost-carrier')) return null;
      const tag = el.tagName?.toLowerCase?.();
      if (tag === 'textarea') return el;
      if (tag === 'input') {
        const type = (el.type || el.getAttribute?.('type') || 'text').toLowerCase();
        if (!['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color'].includes(type)) {
          return el;
        }
      }
      if (el.getAttribute?.('contenteditable') === 'true' || el.isContentEditable === true
          || el.dataset?.lexicalEditor === 'true' || el.getAttribute?.('data-lexical-editor') === 'true') {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  function findComposerAncestor(el) {
    return el?.closest?.(composerSelector) ?? null;
  }

  function editableText(el) {
    return typeof el?.value === 'string' ? el.value : (el?.textContent ?? '');
  }

  function measureCaretViewportX(el, edRect) {
    if (!edRect) return undefined;
    const edRight = edRect.right ?? (edRect.left + (edRect.width ?? 0));
    const tag = el.tagName?.toLowerCase?.();
    if (tag === 'input' || tag === 'textarea') {
      const val = el.value ?? '';
      const pos = typeof el.selectionStart === 'number' ? el.selectionStart : val.length;
      const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
      const col = Math.max(0, pos - lineStart);
      return clamp(edRect.left + 10 + col * 7.5, edRect.left, edRight);
    }
    const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const rects = range.getClientRects?.();
      if (rects?.length) {
        const r = rects[rects.length - 1];
        if (Number.isFinite(r.left)) return clamp(r.left, edRect.left, edRight);
      }
      const br = range.getBoundingClientRect?.();
      if (br && Number.isFinite(br.left) && br.left > 0) return clamp(br.left, edRect.left, edRight);
    }
    const line = editableText(el).split('\n').pop() ?? '';
    return clamp(edRect.left + 10 + line.length * 7.5, edRect.left, edRight);
  }

  function clearTrackAvoidance(track) {
    if (track.overlay.dataset.avoiding) delete track.overlay.dataset.avoiding;
    track.avoidX = undefined;
  }

  function detectBackdrop() {
    let hasComposerText = false;
    let pane = document;
    for (const track of mounted.values()) {
      if (anchor && track.overlay.contains(anchor)) pane = track.pane || document;
      const fields = track.composer?.querySelectorAll?.('textarea, input, [contenteditable="true"], [data-lexical-editor="true"]') ?? [];
      for (const field of fields) {
        if (editableText(field).trim().length > 0) {
          hasComposerText = true;
          break;
        }
      }
      if (hasComposerText) break;
    }
    if (!hasComposerText && activeEditable?.isConnected && editableText(activeEditable).trim().length > 0) {
      hasComposerText = true;
    }
    if (hasComposerText) return 'composing';
    const scope = pane && pane !== document && pane.isConnected ? pane : document;
    const contentNodes = scope.querySelectorAll?.(
      'article, pre, .prose, .markdown, [role="dialog"], [role="alertdialog"], [data-message-id], [data-testid*="message"], [data-testid="conversation-turn"]'
    ) ?? [];
    for (const item of contentNodes) {
      if (item.closest?.('.antipet-composer-ghosts, .antipet-ghost-popover, .surface-composer, #antigravity\\.agentSidePanelInputBox, [data-testid="conversation-row-sidebar"]')) {
        continue;
      }
      if (item.getClientRects?.().length && (item.textContent ?? '').trim().length > 0) {
        return 'busy';
      }
    }
    return 'clear';
  }

  function refreshAvoidance() {
    const currentTime = now();
    const el = activeEditable?.isConnected ? activeEditable : findEditable(document.activeElement);
    const typedRecently = currentTime - lastTypedAt < 2200;
    const focused = Boolean(el && document.activeElement === el);
    const hasText = Boolean(el && editableText(el).trim().length > 0);
    const active = Boolean(el && (typedRecently || (focused && hasText)));
    if (!active) {
      for (const track of mounted.values()) clearTrackAvoidance(track);
      if (popover && !popover.hidden && anchor) popover.dataset.backdrop = detectBackdrop();
      return;
    }
    const ownerComposer = findComposerAncestor(el);
    const edRect = el.getBoundingClientRect?.();
    let woke = false;
    for (const track of mounted.values()) {
      if (ownerComposer && ownerComposer !== track.composer) {
        clearTrackAvoidance(track);
        continue;
      }
      const inside = ownerComposer === track.composer;
      const overlayRect = track.overlay.getBoundingClientRect?.();
      let vertGap = Infinity;
      let horizOverlap = false;
      if (edRect && overlayRect && overlayRect.width > 0) {
        const edRight = edRect.right ?? (edRect.left + (edRect.width ?? 0));
        const overlayRight = overlayRect.right ?? (overlayRect.left + (overlayRect.width ?? 0));
        const edBottom = edRect.bottom ?? (edRect.top + (edRect.height ?? 0));
        const overlayBottom = overlayRect.bottom ?? (overlayRect.top + (overlayRect.height ?? 0));
        horizOverlap = edRight > overlayRect.left && edRect.left < overlayRight;
        vertGap = edBottom < overlayRect.top ? overlayRect.top - edBottom
          : edRect.top > overlayBottom ? edRect.top - overlayBottom : 0;
      }
      const near = Boolean(horizOverlap && vertGap <= 64);
      if (!inside && !near) {
        clearTrackAvoidance(track);
        continue;
      }
      const nextMode = !inside && vertGap <= 20 ? 'overlap' : 'near';
      if (track.overlay.dataset.avoiding !== nextMode) track.overlay.dataset.avoiding = nextMode;
      if (overlayRect && overlayRect.width > 0) {
        const vx = measureCaretViewportX(el, edRect);
        if (vx !== undefined) {
          const localX = vx - overlayRect.left;
          track.avoidX = localX >= -20 && localX <= overlayRect.width + 20
            ? clamp(localX, 0, overlayRect.width) : undefined;
          woke = true;
        }
      }
    }
    if (popover && !popover.hidden && anchor) popover.dataset.backdrop = detectBackdrop();
    if (woke) wakeFrames();
  }

  function markTypingActivity(ed) {
    activeEditable = ed;
    lastTypedAt = now();
    clearTimeout(avoidClearTimer);
    avoidClearTimer = setTimeout(() => {
      avoidClearTimer = undefined;
      refreshAvoidance();
    }, 2200);
    refreshAvoidance();
  }

  function placeCard() {
    if (!anchor || popover.hidden) return;
    const bounds = anchor.getBoundingClientRect?.();
    if (!bounds) return;
    const gap = 6;
    const verticalGap = 8;
    const viewport = document.documentElement;
    popover.style.maxWidth = Math.max(0, Math.min(300, viewport.clientWidth - gap * 2)) + 'px';
    const box = popover.getBoundingClientRect?.();
    if (!box) return;
    const left = bounds.left + (bounds.width - box.width) / 2;
    const roomAbove = bounds.top - verticalGap * 2;
    const below = Math.max(verticalGap, Math.min(bounds.bottom + verticalGap, viewport.clientHeight - verticalGap));
    const roomBelow = viewport.clientHeight - below - verticalGap;
    // Measure unclipped content so a card clipped below the trigger cannot keep flipping sides.
    const height = Math.max(box.height, (popover.scrollHeight ?? 0) + (popover.offsetHeight ?? 0) - (popover.clientHeight ?? 0));
    const flip = height > roomAbove && roomBelow > roomAbove;
    const available = Math.max(0, flip ? roomBelow : roomAbove);
    popover.style.maxHeight = available + 'px';
    popover.style.visibility = flip && below <= bounds.bottom ? 'hidden' : '';
    popover.style.left = Math.max(gap, Math.min(left, viewport.clientWidth - box.width - gap)) + 'px';
    popover.style.top = (flip ? below : Math.max(verticalGap, bounds.top - Math.min(height, available) - verticalGap)) + 'px';
  }

  function openCard(trigger, label, content, focus = false) {
    clearTimeout(hideTimer);
    clearTimeout(cardFadeTimer);
    fadingAnchor = undefined;
    if (!popover) {
      popover = node('div', 'antipet-ghost-popover');
      popover.id = 'antipet-ghost-popover';
      popover.setAttribute('role', 'group');
      document.body.append(popover);
    }
    if (anchor !== trigger) anchor?.setAttribute('aria-expanded', 'false');
    anchor = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    popover.setAttribute('aria-label', label);
    popover.dataset.motion = animate() ? motion : 'still';
    popover.dataset.phase = 'open';
    popover.dataset.backdrop = detectBackdrop();
    popover.inert = false;
    popover.replaceChildren(...content);
    popover.hidden = false;
    placeCard();
    wakeFrames();
    if (focus) popover.querySelector('button')?.focus();
  }

  function pathCids(href) {
    return href?.match(/^\/c\/([^/?#]+)/)?.[1].split('+').filter(validCid) ?? [];
  }

  function containerCid(el) {
    return [el?.dataset.cascadeId, el?.dataset.conversationId].find(validCid);
  }

  function selectedCids(scope) {
    return [...scope.querySelectorAll(selectedRow)].flatMap((row) => {
      const cid = containerCid(row);
      return cid ? [cid] : pathCids(row.getAttribute('href') || row.querySelector('a[href^="/c/"]')?.getAttribute('href'));
    });
  }

  function mountedCids(scope) {
    return [...scope.querySelectorAll(conversationContainer)]
      .filter((el) => !el.closest(sidebar + ', [role="tab"]') && el.getClientRects().length)
      .map(containerCid).filter(Boolean);
  }

  function currentCids(composer, pane, routeCids) {
    const cid = containerCid(composer.closest(conversationContainer));
    if (cid) return [cid];
    if (pane !== document) {
      const selected = selectedCids(pane);
      if (selected.length) return selected;
      const mounted = [...new Set(mountedCids(pane))];
      if (mounted.length === 1) return mounted;
    }
    return routeCids.length ? routeCids : selectedCids(document);
  }

  async function dismiss(task) {
    if (!validCid(task.conversationId)) return false;
    const aborter = new AbortController();
    dismissRequests.add(aborter);
    try {
      const res = await fetch(baseUrl + '/dismiss', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: task.conversationId, expectedState: task.state, expectedUpdatedAtMs: task.updatedAtMs
        }),
        signal: aborter.signal
      });
      return res.ok && (typeof res.json !== 'function' || (await res.json()).dismissed === true);
    } catch {
      return false;
    } finally {
      dismissRequests.delete(aborter);
    }
  }

  const taskVersion = (task) => task.state + ':' + task.updatedAtMs;

  async function dismissWithHop(task) {
    if (!animate()) return dismiss(task);
    const cid = task.conversationId;
    const version = taskVersion(task);
    if (interactiveDismissals.get(cid)?.version === version) return;
    // The hub can publish the removal over SSE before the POST finishes.
    const intent = { version, confirmed: false };
    interactiveDismissals.set(cid, intent);
    const dismissed = await dismiss(task);
    if (interactiveDismissals.get(cid) !== intent) return;
    if (dismissed) {
      intent.confirmed = true;
      syncComposers();
    } else {
      interactiveDismissals.delete(cid);
      syncComposers();
    }
  }

  function jump(task, pane) {
    const cid = task.conversationId;
    if (!validCid(cid)) return;
    const linkFor = (id) => {
      const href = '[href="/c/' + id + '"]';
      return document.querySelector(sidebar + ' a' + href + ', a' + sidebar + href);
    };
    const direct = linkFor(cid);
    const target = task.isBtw && !direct && validCid(task.parentId) ? task.parentId : cid;
    const link = direct || linkFor(target);
    const useNavigator = typeof window.__ag_navigate_to_conversation === 'function';
    let clickedLink = false;
    const arrived = (id) => (clickedLink && target === id)
      || (useNavigator && pathCids(window.location.pathname).includes(id))
      || selectedCids(document).includes(id) || mountedCids(document).includes(id);
    try {
      if (useNavigator) {
        Promise.resolve(window.__ag_navigate_to_conversation(target)).catch(() => {});
      } else if (link) {
        link.click();
        clickedLink = true;
      } else {
        window.history.pushState(null, '', '/c/' + target);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
    } catch {
      return;
    }
    const started = Date.now();
    const currentGeneration = generation;
    let selectedTab;
    function confirm() {
      if (currentGeneration !== generation) return;
      if (target !== cid && arrived(target)) {
        const scope = pane !== document && pane.isConnected ? pane : document;
        const sideQuestion = 'side_question__' + cid;
        const tab = scope.querySelector('[role="tab"][data-cascade-id="' + cid + '"], [role="tab"][data-conversation-id="' + cid + '"], [role="tab"][href="/c/' + cid + '"]')
          || scope.querySelector(['id', 'data-testid', 'href', 'aria-controls', 'data-value']
            .map((attr) => '[role="tab"][' + attr + '*="' + sideQuestion + '"]').join(', '));
        if (tab && tab !== selectedTab) {
          selectedTab = tab;
          tab.click();
          tab.focus();
        }
      }
      if (arrived(cid) || (selectedTab?.isConnected && selectedTab.getAttribute('aria-selected') === 'true')) {
        if (task.state === 'ready') void dismissWithHop(task);
        else syncComposers();
        scheduleSync();
      } else if (Date.now() - started < 600) {
        const id = setTimeout(() => {
          pendingJumps.delete(id);
          confirm();
        }, Math.min(40, Math.max(1, 600 - (Date.now() - started))));
        pendingJumps.add(id);
      }
    }
    confirm();
    scheduleSync();
  }

  function taskCard(ghost, task, focus) {
    if (ghost.exitTimer !== undefined) return;
    const { trigger } = ghost;
    unlisten(cardItems);
    const title = node('div', 'antipet-ghost-title', task.title);
    const meta = node('div', 'antipet-ghost-meta');
    if (task.project) meta.append(node('span', '', task.project));
    if (task.isBtw) meta.append(node('span', 'antipet-ghost-pill', 'BTW'));
    const details = node('div', 'antipet-ghost-meta', task.detail);
    const pill = node('span', 'antipet-ghost-pill', status[task.state][0]);
    pill.dataset.state = task.state;
    details.prepend(pill);
    const content = [title, meta, details];
    if (task.ctxTokens > 0) {
      const context = node('span', 'antipet-ghost-pill', Math.round(task.ctxTokens / 1000) + 'K 上下文');
      context.dataset.context = task.ctxTokens >= 300000 ? 'critical' : task.ctxTokens >= 200000 ? 'high' : task.ctxTokens >= 150000 ? 'warm' : 'low';
      const usage = node('div', 'antipet-ghost-meta', '缓存命中 ' + Math.round((task.cacheRate || 0) * 100) + '%');
      usage.prepend(context);
      content.push(usage);
    }
    const note = [task.recLabel, task.summaryTip].filter(Boolean).join(' · ');
    if (note) content.push(node('div', 'antipet-ghost-note', note));
    const hide = button('antipet-ghost-dismiss', '×');
    hide.setAttribute('aria-label', '清除提醒');
    listen(cardItems, hide, 'click', (event) => {
      event.stopPropagation();
      trigger.focus();
      closeCard();
      void dismissWithHop(task);
    });
    content.push(node('div', 'antipet-ghost-hint', '再次点击幽灵或卡片跳转对话'), hide);
    openCard(trigger, task.title, content, focus);
    popover.dataset.kind = 'task';
    listen(cardItems, popover, 'click', (event) => {
      if (event.target?.closest?.('.antipet-ghost-dismiss')) return;
      if (ghost.exitTimer !== undefined) return;
      closeCard();
      jump(task, ghost.track?.pane ?? document);
    });
  }

  function addCardControls(scope, trigger, open, hover) {
    trigger.setAttribute('aria-controls', 'antipet-ghost-popover');
    trigger.setAttribute('aria-expanded', 'false');
    if (hover) {
      const scheduleOpen = () => {
        if (anchor === trigger) {
          clearTimeout(hideTimer);
          return;
        }
        cancelOpen();
        const delay = anchor && popover && !popover.hidden ? 120 : 260;
        if (delay === 120) clearTimeout(hideTimer);
        openTimer = setTimeout(() => {
          openTimer = undefined;
          open(false);
        }, delay);
      };
      listen(scope, trigger, 'mouseenter', scheduleOpen);
      listen(scope, trigger, 'focus', scheduleOpen);
      listen(scope, trigger, 'mouseleave', () => { cancelOpen(); scheduleClose(); });
      listen(scope, trigger, 'blur', () => { cancelOpen(); scheduleClose(); });
    }
    listen(scope, trigger, 'keydown', (event) => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      cancelOpen();
      open(true);
    });
  }

  function updateTask(ghost, task, current) {
    const { lane, trigger } = ghost;
    trigger.dataset.cid = task.conversationId;
    if (ghost.state !== task.state) {
      ghost.state = lane.dataset.state = trigger.dataset.state = task.state;
      ghost.target = ghost.restUntil = ghost.nextZzzAt = undefined;
      delete lane.dataset.shy;
    }
    if (task.isBtw) trigger.dataset.btw = '1';
    else delete trigger.dataset.btw;
    if (current) trigger.setAttribute('aria-current', 'true');
    else trigger.removeAttribute?.('aria-current');
    const changed = !ghost.task || JSON.stringify(ghost.task) !== JSON.stringify(task);
    ghost.task = task;
    if (!changed) return;
    trigger.setAttribute('aria-label', task.title + ' · ' + status[task.state][0]);
    updateBadge(ghost, 'antipet-ghost-badge', status[task.state][1]);
    if (anchor === trigger) taskCard(ghost, task, popover.contains(document.activeElement));
  }

  function updateBadge(ghost, className, label) {
    if (!label && className !== 'antipet-ghost-offline-dot') {
      ghost.badge?.remove();
      ghost.badge = undefined;
      return;
    }
    if (!ghost.badge) {
      ghost.badge = node('span', className, label);
      ghost.trigger.append(ghost.badge);
    } else {
      ghost.badge.className = className;
      if (ghost.badge.textContent !== label) ghost.badge.textContent = label;
    }
  }

  function updateOverflow(track, extra) {
    if (!extra.length) {
      if (!track.overflow) return;
      if (anchor === track.overflow) closeCard();
      unlisten(track.overflowListeners);
      track.overflow.remove();
      track.overflow = track.openOverflow = undefined;
      track.extra = [];
      delete track.overlay.dataset.overflow;
      return;
    }
    const changed = JSON.stringify(extra) !== JSON.stringify(track.extra);
    track.extra = extra;
    if (!track.overflow) {
      const trigger = button('antipet-ghost-overflow-btn');
      track.overflow = trigger;
      track.overflowListeners = [];
      const open = (focus, cid) => {
        unlisten(cardItems);
        const options = track.extra.map((task) => {
          const item = button('antipet-ghost-overflow-item', task.title + ' · ' + status[task.state][0]);
          item.dataset.cid = task.conversationId;
          listen(cardItems, item, 'click', () => { closeCard(); jump(task, track.pane); });
          return item;
        });
        openCard(trigger, '更多对话', options);
        popover.dataset.kind = 'overflow';
        if (focus) (options.find((item) => item.dataset.cid === cid) ?? options[0])?.focus();
      };
      track.openOverflow = open;
      addCardControls(track.overflowListeners, trigger, open, false);
      listen(track.overflowListeners, trigger, 'click', () => { if (anchor === trigger) closeCard(); else open(true); });
      track.overlay.append(trigger);
      track.overlay.dataset.overflow = '1';
    }
    const label = '+' + extra.length;
    if (track.overflow.textContent !== label) {
      track.overflow.textContent = label;
      track.overflow.setAttribute('aria-label', '更多对话 · ' + extra.length);
    }
    if (changed && anchor === track.overflow) {
      const focused = document.activeElement;
      track.openOverflow(popover.contains(focused), focused?.dataset.cid);
    }
  }

  const paneAssignments = new Map();

  function renderLive(track, current, assignedTasks, allTasks, isPrimary) {
    const online = Boolean(snapshot);
    track.overlay.dataset.bridge = online ? 'online' : 'offline';
    const tasks = assignedTasks.filter((task) => !current.includes(task.conversationId));
    const keep = new Set();
    for (const task of tasks.slice(0, injected.maxGhosts)) {
      const key = 'task:' + task.conversationId;
      keep.add(key);
      const ghost = track.ghosts.get(key) ?? makeGhost(track, key, task.state);
      if (ghost.exitTimer !== undefined) revive(ghost);
      updateTask(ghost, task, false);
    }
    const extra = tasks.slice(injected.maxGhosts);
    updateOverflow(track, extra);
    if (isPrimary && !tasks.length && (!online || !injected.hideWhenIdle)) {
      keep.add('placeholder');
      const ghost = track.ghosts.get('placeholder') ?? makeGhost(track, 'placeholder', 'idle');
      if (ghost.exitTimer !== undefined) revive(ghost);
      ghost.lane.setAttribute('aria-label', online ? '待机' : 'Ghost Hub 离线');
      ghost.trigger.setAttribute('aria-label', online ? '戳一下待机幽灵' : '戳一下幽灵 · Ghost Hub 离线');
      updateBadge(ghost, online ? 'antipet-ghost-badge' : 'antipet-ghost-offline-dot', online ? 'Zz' : '');
    }
    for (const [key, ghost] of track.ghosts) {
      if (keep.has(key)) continue;
      const cid = ghost.task?.conversationId;
      const intent = interactiveDismissals.get(cid);
      const dismissed = intent && intent.version === taskVersion(ghost.task)
        && !extra.some((task) => task.conversationId === cid);
      const isSoftLeave = cid && !extra.some((task) => task.conversationId === cid)
        && allTasks.some((task) => task.conversationId === cid);
      exitGhost(track, ghost, dismissed ? 'hop' : isSoftLeave ? 'self-fade' : 'exit');
    }
    layoutTrack(track);
  }

  function partitionTasks(composers, currentByComposer) {
    const allTasks = snapshot?.tasks ?? [];
    const activeTasks = allTasks.filter((task) => {
      const intent = interactiveDismissals.get(task.conversationId);
      if (intent?.confirmed && intent.version === taskVersion(task)) return false;
      return true;
    });
    const activeCids = new Set(activeTasks.map((t) => t.conversationId));
    for (const [cid, comp] of paneAssignments) {
      if (!activeCids.has(cid) || !composers.includes(comp)) {
        paneAssignments.delete(cid);
      }
    }
    const eligibleFor = (task) => composers.filter((comp) => {
      const cur = currentByComposer.get(comp);
      if (!cur.includes(task.conversationId)) return true;
      // Hold an in-flight ready dismissal on its current track so hop wins over self-fade.
      const intent = interactiveDismissals.get(task.conversationId);
      const track = mounted.get(comp);
      return Boolean(intent && !intent.confirmed && intent.version === taskVersion(task)
        && track?.ghosts.has('task:' + task.conversationId));
    });

    const pool = activeTasks.filter((task) => eligibleFor(task).length > 0);
    for (const task of pool) {
      const eligible = eligibleFor(task);
      const existing = paneAssignments.get(task.conversationId);
      if (existing && !eligible.includes(existing)) {
        paneAssignments.delete(task.conversationId);
      }
    }

    if (composers.length === 1) {
      for (const task of pool) paneAssignments.set(task.conversationId, composers[0]);
    } else if (composers.length > 1) {
      const sideQuota = pool.length <= 1 ? 0 : Math.min(2, Math.max(1, Math.floor(pool.length / composers.length)));
      const counts = new Map(composers.map((c) => [c, 0]));
      for (const task of pool) {
        const assigned = paneAssignments.get(task.conversationId);
        if (assigned) counts.set(assigned, (counts.get(assigned) ?? 0) + 1);
      }
      // Assign unassigned tasks: keep primary slots on main, share overflow/tail with side composers.
      const unassigned = pool.filter((task) => !paneAssignments.has(task.conversationId));
      const desiredMain = Math.max(1, pool.length - sideQuota * (composers.length - 1));
      for (const task of unassigned) {
        const eligible = eligibleFor(task);
        let chosen;
        if (eligible.includes(composers[0]) && (counts.get(composers[0]) ?? 0) < desiredMain) {
          chosen = composers[0];
        } else {
          chosen = eligible
            .filter((c) => c !== composers[0] && (counts.get(c) ?? 0) < sideQuota)
            .sort((a, b) => (counts.get(a) ?? 0) - (counts.get(b) ?? 0))[0];
        }
        if (!chosen) chosen = eligible.includes(composers[0]) ? composers[0] : eligible[0];
        paneAssignments.set(task.conversationId, chosen);
        counts.set(chosen, (counts.get(chosen) ?? 0) + 1);
      }
      // If a new side composer opened and is under quota, rebalance from main's tail (preserving >=1 on main).
      for (const side of composers.slice(1)) {
        while ((counts.get(side) ?? 0) < sideQuota) {
          const donorTask = [...pool].reverse().find((task) => {
            const owner = paneAssignments.get(task.conversationId);
            return owner === composers[0] && (counts.get(composers[0]) ?? 0) > 1 && eligibleFor(task).includes(side);
          }) || [...pool].reverse().find((task) => {
            const owner = paneAssignments.get(task.conversationId);
            return owner !== side && (counts.get(owner) ?? 0) > 1 && eligibleFor(task).includes(side);
          });
          if (!donorTask) break;
          const prev = paneAssignments.get(donorTask.conversationId);
          counts.set(prev, (counts.get(prev) ?? 0) - 1);
          paneAssignments.set(donorTask.conversationId, side);
          counts.set(side, (counts.get(side) ?? 0) + 1);
        }
      }
    }

    const byComposer = new Map(composers.map((c) => [c, []]));
    for (const task of pool) {
      const comp = paneAssignments.get(task.conversationId);
      if (comp) byComposer.get(comp)?.push(task);
    }
    return { byComposer, allTasks };
  }

  function reconcileAmbient(composers) {
    const counts = [];
    if (composers.length === 1) {
      counts.push(count);
    } else if (composers.length > 1) {
      let remaining = Math.max(0, count - 1);
      const sideQuota = Math.min(2, Math.max(1, Math.floor(count / composers.length)));
      const sideCounts = composers.slice(1).map(() => {
        const take = Math.min(remaining, sideQuota);
        remaining -= take;
        return take;
      });
      counts.push(Math.min(count, 1) + remaining, ...sideCounts);
    }
    let cursor = 0;
    composers.forEach((composer, index) => {
      const track = mounted.get(composer);
      if (!track) return;
      const n = counts[index] ?? 0;
      const keep = new Set();
      for (let i = 0; i < n; i += 1) {
        const key = 'ambient:' + (cursor++);
        keep.add(key);
        const ghost = track.ghosts.get(key) ?? makeGhost(track, key, 'ambient');
        if (ghost.exitTimer !== undefined) revive(ghost);
      }
      for (const [key, ghost] of track.ghosts) {
        if (!keep.has(key)) exitGhost(track, ghost, 'self-fade');
      }
      layoutTrack(track);
    });
  }

  function acceptEvent(event) {
    if (!/^event: *snapshot$/m.test(event)) return;
    const data = [...event.matchAll(/^data: ?(.*)$/gm)].map((match) => match[1]).join('\n');
    try {
      const next = JSON.parse(data);
      if (next.ok !== true || !Array.isArray(next.tasks) || !Number.isFinite(next.seq)
          || (snapshot && next.seq <= snapshot.seq)) return;
      snapshot = { ...next, tasks: next.tasks.filter((task) => validCid(task?.conversationId)
        && Object.hasOwn(status, task.state) && task.state !== 'idle') };
      retryDelay = 1500;
      syncComposers();
      const versions = new Map(snapshot.tasks.map((task) => [task.conversationId, taskVersion(task)]));
      for (const [cid, intent] of interactiveDismissals) {
        if (intent.version !== versions.get(cid)) interactiveDismissals.delete(cid);
      }
    } catch {
      // A malformed event is isolated from subsequent frames on the same stream.
    }
  }

  async function connect() {
    if (document.hidden || controller || window.__antipetComposerGhostsCleanup !== cleanup) return;
    const attempt = ++generation;
    const active = () => attempt === generation && !document.hidden;
    controller = new AbortController();
    try {
      const res = await fetch(baseUrl + '/events', { headers: auth, signal: controller.signal, cache: 'no-store' });
      if (!active()) return;
      if (!res.ok || !res.body) throw new Error('Ghost Hub stream unavailable');
      const decoder = new TextDecoder();
      const reader = res.body.getReader();
      let buffer = '';
      try {
        while (active()) {
          const { value, done } = await reader.read();
          if (done || !active()) break;
          buffer += decoder.decode(value, { stream: true });
          let frame;
          while ((frame = /\r?\n\r?\n/.exec(buffer))) {
            acceptEvent(buffer.slice(0, frame.index));
            buffer = buffer.slice(frame.index + frame[0].length);
          }
          if (buffer.length > 2_000_000) break;
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
    } catch {
      // The offline ghost is shown until the next successful snapshot.
    } finally {
      if (active()) {
        controller.abort();
        controller = undefined;
        snapshot = undefined;
        syncComposers();
        retryTimer = setTimeout(() => { if (active()) void connect(); }, retryDelay);
        retryDelay = retryDelay >= 6000 ? 15_000 : retryDelay * 2;
      }
    }
  }

  function disconnect() {
    generation++;
    controller?.abort();
    controller = undefined;
    clearTimeout(retryTimer);
    for (const id of pendingJumps) clearTimeout(id);
    pendingJumps.clear();
    for (const aborter of dismissRequests) aborter.abort();
    dismissRequests.clear();
    closeCard(true);
    interactiveDismissals.clear();
    paneAssignments.clear();
    snapshot = undefined;
    retryDelay = 1500;
  }

  function outsideCard(event) {
    if (anchor && !anchor.contains(event.target) && !popover.contains(event.target)) closeCard();
  }

  function escapeCard(event) {
    if (!anchor || event.key !== 'Escape') return;
    const trigger = anchor;
    trigger.focus();
    closeCard();
    event.stopPropagation();
  }

  function syncComposers() {
    const visible = [...document.querySelectorAll(composerSelector)].filter((composer) => {
      if (!composer.getClientRects().length) return false;
      return window.getComputedStyle(composer).visibility === 'visible';
    });
    const surfaces = visible.filter((composer) => composer.matches('.surface-composer'));
    // Prefer the surface over its input-box wrapper, then skip nested matches.
    const candidates = visible.filter((composer) => composer.matches('.surface-composer')
      || !surfaces.some((surface) => composer.contains(surface)));
    const composers = candidates.filter((composer) => !candidates.some((ancestor) =>
      ancestor !== composer && ancestor.contains(composer)));
    const routeCids = live ? pathCids(window.location.pathname) : [];

    for (const [composer, track] of mounted) {
      if (composers.includes(composer)) continue;
      unmountTrack(track);
      mounted.delete(composer);
    }

    let mountedNew = false;
    const currentByComposer = new Map();
    for (const [index, composer] of composers.entries()) {
      let track = mounted.get(composer);
      if (!track) {
        track = createOverlay(composer);
        mountedNew = true;
      }
      const { overlay } = track;
      if (overlay.parentElement !== composer) composer.append(overlay);
      mounted.set(composer, track);
      const pane = composer.closest('[data-pane-id], .agy-sheet, .agy-inset-shell, main') || document;
      track.pane = pane;
      track.snowActive = isSnowActive(track);
      const working = composer.querySelector('[data-testid="input-cancel-button"]')
        || pane.querySelector('[data-testid="status-loading-spinner"], [data-testid="input-cancel-button"]');
      const state = working ? 'working' : 'idle';
      if (overlay.dataset.state !== state) overlay.dataset.state = state;
      if (live) {
        const paneRoute = routeCids.length === composers.length ? [routeCids[index]] : routeCids;
        currentByComposer.set(composer, currentCids(composer, pane, paneRoute));
      }
    }
    if (live) {
      const { byComposer, allTasks } = partitionTasks(composers, currentByComposer);
      composers.forEach((composer, index) => {
        const track = mounted.get(composer);
        const current = currentByComposer.get(composer) ?? [];
        const assigned = byComposer.get(composer) ?? [];
        renderLive(track, current, assigned, allTasks, index === 0);
      });
    } else {
      reconcileAmbient(composers);
    }
    if (mountedNew) wakeFrames();
    else updateFrames();
  }

  function scheduleSync() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      syncComposers();
    }, 250);
  }

  function syncVisibility() {
    if (document.hidden) {
      document.documentElement.dataset.antipetHidden = '1';
      if (live) disconnect();
    } else {
      delete document.documentElement.dataset.antipetHidden;
      if (live && document.body) {
        syncComposers();
        void connect();
      }
    }
    syncMotion();
  }

  function trackPointer(event) {
    if (event.pointerType === 'touch' || !animate()) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (frameTimer !== undefined) {
      for (const track of mounted.values()) {
        const b = track.bounds;
        if (!b || (pointer.x >= b.box.left - 48 && pointer.x <= b.box.left + b.width + 48
            && pointer.y >= b.box.top - 56 && pointer.y <= b.box.bottom + 56)) {
          wakeFrames();
          break;
        }
      }
    }
  }

  function clearPointer() {
    if (!pointer) return;
    pointer = undefined;
    wakeFrames();
  }

  const observer = new MutationObserver(scheduleSync);

  function start() {
    syncComposers();
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: false,
      attributes: live,
      ...(live ? { attributeFilter: ['data-selected', 'data-cascade-id', 'data-conversation-id', 'href', 'aria-selected'] } : {})
    });
    const isOverlayContextTarget = (target) => {
      if (!target?.closest) return false;
      const interactiveHit = target.closest('.antipet-ghost-btn, .antipet-ghost-overflow-btn, .antipet-ghost-carrier, .antipet-ghost-popover');
      const overlayHit = target.closest(overlaySelector);
      return Boolean(interactiveHit || (overlayHit && overlayHit.dataset?.mode === 'live'));
    };
    listen(listeners, document, 'contextmenu', (event) => {
      if (!isOverlayContextTarget(event.target)) return;
      event.preventDefault();
      suppressCustomContextMenu();
    }, true);
    listen(listeners, document, 'contextmenu', (event) => {
      if (!isOverlayContextTarget(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      suppressCustomContextMenu();
    });
    listen(listeners, document, 'focusin', (event) => {
      const ed = findEditable(event.target);
      if (ed) {
        if (anchor && !popover?.contains(event.target)) closeCard();
        activeEditable = ed;
        refreshAvoidance();
      } else if (activeEditable) {
        activeEditable = null;
        lastTypedAt = -Infinity;
        clearTimeout(avoidClearTimer);
        avoidClearTimer = undefined;
        refreshAvoidance();
      }
    });
    listen(listeners, document, 'focusout', (event) => {
      if (activeEditable && (event.target === activeEditable || activeEditable.contains?.(event.target))) {
        activeEditable = null;
        lastTypedAt = -Infinity;
        clearTimeout(avoidClearTimer);
        avoidClearTimer = undefined;
        refreshAvoidance();
      }
    });
    listen(listeners, document, 'input', (event) => {
      const ed = findEditable(event.target);
      if (ed) markTypingActivity(ed);
    }, { passive: true });
    listen(listeners, document, 'keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (!(event.key?.length === 1 || event.key === 'Backspace' || event.key === 'Delete' || event.key === 'Enter' || event.isComposing)) return;
      const ed = findEditable(event.target);
      if (ed) markTypingActivity(ed);
    }, { passive: true });
    listen(listeners, document, 'selectionchange', () => {
      const ed = findEditable(document.activeElement);
      if (ed) {
        activeEditable = ed;
        refreshAvoidance();
      }
    }, { passive: true });
    if (hasRaf) {
      listen(listeners, document, 'pointermove', trackPointer, { passive: true });
      listen(listeners, document.documentElement, 'pointerleave', clearPointer);
      listen(listeners, window, 'blur', clearPointer);
      listen(listeners, reduced, 'change', syncMotion);
    }
    if (live) {
      listen(listeners, document, 'pointerdown', outsideCard);
      listen(listeners, document, 'keydown', escapeCard);
      listen(listeners, window, 'popstate', scheduleSync);
      listen(listeners, window, 'resize', () => { invalidateBounds(); placeCard(); refreshAvoidance(); });
      listen(listeners, window, 'scroll', () => { invalidateBounds(); placeCard(); refreshAvoidance(); }, true);
      void connect();
    } else if (hasRaf) {
      listen(listeners, window, 'resize', () => { invalidateBounds(); refreshAvoidance(); });
    }
  }

  function cleanup() {
    if (window.__antipetComposerGhostsCleanup !== cleanup) return;
    observer.disconnect();
    clearTimeout(timer);
    timer = undefined;
    cancelOpen();
    clearTimeout(avoidClearTimer);
    avoidClearTimer = undefined;
    activeEditable = null;
    lastTypedAt = -Infinity;
    for (const entry of [...activeDrags]) entry.cancel();
    stopFrames();
    unlisten(listeners);
    if (live) {
      disconnect();
      unlisten(cardListeners);
      popover?.remove();
    }
    for (const track of mounted.values()) unmountTrack(track);
    mounted.clear();
    paneAssignments.clear();
    document.querySelectorAll(overlaySelector).forEach((overlay) => overlay.remove());
    document.querySelectorAll('.antipet-ghost-carrier').forEach((carrier) => carrier.remove());
    delete document.documentElement.dataset.antipetHidden;
    delete window.__antipetComposerGhostsCleanup;
  }

  window.__antipetComposerGhostsCleanup = cleanup;
  listen(listeners, document, 'visibilitychange', syncVisibility);
  if (document.body) start();
  else listen(listeners, document, 'DOMContentLoaded', start, { once: true });
  syncVisibility();
  if (typeof ctx !== 'undefined') ctx?.onCleanup?.(cleanup);
})();
