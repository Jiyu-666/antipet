;(() => {
  window.__antipetComposerGhostsCleanup?.();

  const injected = '__ANTIPET_GHOSTS_CONFIG__';
  const { count, placement, motion, size, opacity } = typeof injected === 'string'
    ? { count: 3, placement: 'top-edge', motion: 'calm', size: 22, opacity: 0.92 }
    : injected;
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

  function createOverlay(composer) {
    const overlay = node('div', 'antipet-composer-ghosts pointer-events-none absolute inset-0');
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

    const track = { overlay, ghosts: new Map(), pairs: new Map(), listeners: [], extra: [] };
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
    for (let i = 0; !live && i < count; i += 1) makeGhost(track, 'ambient:' + i, 'ambient');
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
  let cardFadeTimer;
  const pendingJumps = new Set();
  const dismissRequests = new Set();
  const interactiveDismissals = new Map();
  const status = {
    needs_input: ['待确认', '?'], error: ['报错', '×'], ready: ['已完成', '✓'],
    running: ['运行中', ''], background: ['后台', '☾'], idle: ['待机', 'Zz']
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
    background: { speed: 17, rest: 0.82, sleepy: true },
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
    const ghost = { key, lane, trigger, reaction, spark, phaseMs, state, listeners: [], speed: 0, brake: 1, gaze: {} };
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
      addCardControls(ghost.listeners, trigger, (focus) => taskCard(ghost, ghost.task, focus), true);
      listen(ghost.listeners, trigger, 'click', () => {
        if (ghost.exitTimer !== undefined) return;
        closeCard();
        jump(ghost.task, track.pane);
      });
    } else if (interactive) {
      listen(ghost.listeners, trigger, 'click', () => poke(ghost));
    }
    if (interactive) {
      listen(ghost.listeners, trigger, 'contextmenu', (event) => {
        event.preventDefault();
        poke(ghost);
      });
    }
    return ghost;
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
    emote(ghost, Math.random() < 0.65 ? 'heart' : 'sparkle', 650);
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
    const scale = closed ? 0.1 : personalities[ghost.state].sleepy ? 0.55 : 1;
    for (const [name, value] of [['look-x', x], ['look-y', y], ['eye-scale-y', scale]]) {
      if (ghost.gaze[name] === value) continue;
      ghost.gaze[name] = value;
      ghost.lane.style.setProperty('--ghost-' + name, String(value));
    }
  }

  function removeGhost(track, ghost) {
    clearTimeout(ghost.exitTimer);
    clearTimeout(ghost.pokeTimer);
    clearEmote(ghost);
    unlisten(ghost.listeners);
    ghost.lane.remove();
    track.ghosts.delete(ghost.key);
    for (const [key, pair] of track.pairs) {
      if (pair.a === ghost || pair.b === ghost) track.pairs.delete(key);
    }
  }

  function exitGhost(track, ghost, kind) {
    if (ghost.exitTimer !== undefined) return;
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
      const stopDistance = spriteSize / 2 + 5;
      const brake = anchor === ghost.trigger ? 0 : clamp((distance - stopDistance) / (36 - stopDistance), 0, 1);
      ghost.brake += (brake - ghost.brake) * Math.min(1, dt * 16);
      if (hovered) {
        if (!ghost.lane.dataset.hovered) ghost.lane.dataset.hovered = '1';
      } else if (ghost.lane.dataset.hovered) delete ghost.lane.dataset.hovered;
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
        if (ghost.target === undefined && !(ghost.restUntil > time)) {
          const half = (left + right) / 2;
          ghost.target = ghost.x < half ? random(half, right) : random(left, half);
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
      if (time >= ghost.blinkAt + 120) ghost.blinkAt = time + random(3200, 6500);
      const blink = time >= ghost.blinkAt && time < ghost.blinkAt + 120;
      if (blink) nextWake = Math.min(nextWake, Math.max(16, ghost.blinkAt + 120 - time));
      else nextWake = Math.min(nextWake, Math.max(16, ghost.blinkAt - time));
      if (ghost.restUntil > time) nextWake = Math.min(nextWake, Math.max(16, ghost.restUntil - time));
      if (meeting) {
        moving = true;
        nextWake = Math.min(nextWake, Math.max(16, ghost.encounterUntil - time));
      }
      if (Math.abs(ghost.speed) > 0.35 || personality.alert) {
        moving = true;
        if (anchor === ghost.trigger) interactive = true;
      }
      eyes(ghost, distance < 36 ? Math.sign(Math.trunc(dx / 3)) : meeting ? ghost.encounterLook
        : Math.abs(ghost.speed) > 2 ? Math.sign(ghost.speed) : 0,
      typingNow ? 1 : distance < 36 ? Math.sign(Math.trunc(dy / 5)) : 0, blink);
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
        : ghost.state === 'background' ? 6000 : 5200;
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
      if (fadingAnchor) hideCard();
      for (const track of mounted.values()) {
        delete track.overlay.dataset.roaming;
        for (const ghost of [...track.ghosts.values()]) {
          if (ghost.exitTimer !== undefined) removeGhost(track, ghost);
          else {
            ghost.x = ghost.target = ghost.blinkAt = undefined;
            ghost.speed = 0;
            ghost.brake = 1;
            ghost.lastX = ghost.lastTf = ghost.lastSpark = undefined;
            ghost.lane.style.transform = '';
            ghost.spark.style.opacity = '';
            ghost.spark.style.transform = '';
            delete ghost.lane.dataset.phase;
            delete ghost.lane.dataset.hovered;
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

  function hideCard() {
    clearTimeout(cardFadeTimer);
    fadingAnchor = undefined;
    if (!popover) return;
    popover.hidden = true;
    delete popover.dataset.phase;
    unlisten(cardItems);
  }

  function closeCard(immediate = false) {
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
      listen(cardListeners, popover, 'mouseenter', () => clearTimeout(hideTimer));
      listen(cardListeners, popover, 'mouseleave', scheduleClose);
      listen(cardListeners, popover, 'focusout', scheduleClose);
      document.body.append(popover);
    }
    if (anchor !== trigger) anchor?.setAttribute('aria-expanded', 'false');
    anchor = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    popover.setAttribute('aria-label', label);
    popover.dataset.motion = animate() ? motion : 'still';
    popover.dataset.phase = 'open';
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
        scheduleSync();
      } else if (Date.now() - started < 600) {
        const id = setTimeout(() => {
          pendingJumps.delete(id);
          confirm();
        }, Math.min(40, Math.max(1, 600 - (Date.now() - started))));
        pendingJumps.add(id);
      }
    }
    if (task.state === 'ready' || target !== cid) confirm();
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
    listen(cardItems, hide, 'click', () => {
      trigger.focus();
      closeCard();
      void dismissWithHop(task);
    });
    content.push(node('div', 'antipet-ghost-hint', '点击幽灵打开对话'), hide);
    openCard(trigger, task.title, content, focus);
  }

  function addCardControls(scope, trigger, open, hover) {
    trigger.setAttribute('aria-controls', 'antipet-ghost-popover');
    trigger.setAttribute('aria-expanded', 'false');
    if (hover) {
      listen(scope, trigger, 'mouseenter', () => open(false));
      listen(scope, trigger, 'focus', () => open(false));
    }
    listen(scope, trigger, 'mouseleave', scheduleClose);
    listen(scope, trigger, 'blur', scheduleClose);
    listen(scope, trigger, 'keydown', (event) => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      open(true);
    });
  }

  function updateTask(ghost, task, current) {
    const { lane, trigger } = ghost;
    trigger.dataset.cid = task.conversationId;
    if (ghost.state !== task.state) {
      ghost.state = lane.dataset.state = trigger.dataset.state = task.state;
      ghost.target = ghost.restUntil = undefined;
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

  function renderLive(track, current) {
    const allTasks = snapshot?.tasks ?? [];
    const online = Boolean(snapshot);
    track.overlay.dataset.bridge = online ? 'online' : 'offline';
    const tasks = allTasks.filter((task) => {
      const intent = interactiveDismissals.get(task.conversationId);
      return !intent?.confirmed || intent.version !== taskVersion(task);
    });
    const keep = new Set();
    for (const task of tasks.slice(0, injected.maxGhosts)) {
      const key = 'task:' + task.conversationId;
      keep.add(key);
      const ghost = track.ghosts.get(key) ?? makeGhost(track, key, task.state);
      if (ghost.exitTimer !== undefined) revive(ghost);
      updateTask(ghost, task, current.includes(task.conversationId));
    }
    const extra = tasks.slice(injected.maxGhosts);
    updateOverflow(track, extra);
    if (!tasks.length && (!online || !injected.hideWhenIdle)) {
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
      exitGhost(track, ghost, dismissed ? 'hop' : 'exit');
    }
    layoutTrack(track);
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
      const working = composer.querySelector('[data-testid="input-cancel-button"]')
        || pane.querySelector('[data-testid="status-loading-spinner"], [data-testid="input-cancel-button"]');
      const state = working ? 'working' : 'idle';
      if (overlay.dataset.state !== state) overlay.dataset.state = state;
      if (live) {
        const paneRoute = routeCids.length === composers.length ? [routeCids[index]] : routeCids;
        renderLive(track, currentCids(composer, pane, paneRoute));
      } else if (!track.active) {
        layoutTrack(track);
      }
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
      listen(listeners, window, 'resize', () => { invalidateBounds(); placeCard(); });
      listen(listeners, window, 'scroll', () => { invalidateBounds(); placeCard(); }, true);
      void connect();
    } else if (hasRaf) {
      listen(listeners, window, 'resize', invalidateBounds);
    }
  }

  function cleanup() {
    if (window.__antipetComposerGhostsCleanup !== cleanup) return;
    observer.disconnect();
    clearTimeout(timer);
    timer = undefined;
    stopFrames();
    unlisten(listeners);
    if (live) {
      disconnect();
      unlisten(cardListeners);
      popover?.remove();
    }
    for (const track of mounted.values()) unmountTrack(track);
    mounted.clear();
    document.querySelectorAll(overlaySelector).forEach((overlay) => overlay.remove());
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
