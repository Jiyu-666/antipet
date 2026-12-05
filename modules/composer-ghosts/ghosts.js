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

  function element(className) {
    const div = document.createElement('div');
    div.className = className;
    return div;
  }

  function spriteDrift() {
    const drift = element('antipet-ghost-drift');
    const bob = element('antipet-ghost-bob');
    bob.append(sprite.cloneNode(true), element('antipet-ghost-spark'));
    drift.append(bob);
    return drift;
  }

  function createOverlay(composer) {
    const overlay = element('antipet-composer-ghosts pointer-events-none absolute inset-0');
    if (live) {
      overlay.dataset.mode = 'live';
      overlay.setAttribute('role', 'region');
      overlay.setAttribute('aria-label', 'Antipet 对话幽灵');
    } else {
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

    for (let i = 0; !live && i < count; i += 1) {
      const lane = element('antipet-ghost-lane');
      lane.append(spriteDrift());
      overlay.append(lane);
    }
    return overlay;
  }

  const mounted = new Map();
  const rendered = new WeakMap();
  let timer;
  let generation = 0;
  let controller;
  let retryTimer;
  let retryDelay = 1500;
  let snapshot;
  let popover;
  let anchor;
  let hideTimer;
  const pendingJumps = new Set();
  const dismissRequests = new Set();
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

  function closeCard() {
    clearTimeout(hideTimer);
    if (popover) popover.hidden = true;
    anchor?.setAttribute('aria-expanded', 'false');
    anchor = undefined;
  }

  function scheduleClose() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!popover?.contains(document.activeElement)) closeCard();
    }, 140);
  }

  function placeCard() {
    if (!anchor || popover.hidden) return;
    const gap = 6;
    const verticalGap = 8;
    const viewport = document.documentElement;
    popover.style.maxWidth = Math.max(0, Math.min(300, viewport.clientWidth - gap * 2)) + 'px';
    popover.style.maxHeight = Math.max(0, viewport.clientHeight - verticalGap * 2) + 'px';
    const bounds = anchor.getBoundingClientRect();
    const box = popover.getBoundingClientRect();
    const left = bounds.left + (bounds.width - box.width) / 2;
    const above = bounds.top - box.height - verticalGap;
    const flip = above < verticalGap;
    const below = Math.max(verticalGap, Math.min(bounds.bottom + verticalGap, viewport.clientHeight - verticalGap));
    if (flip) popover.style.maxHeight = Math.max(0, viewport.clientHeight - below - verticalGap) + 'px';
    popover.style.visibility = flip && below <= bounds.bottom ? 'hidden' : '';
    popover.style.left = Math.max(gap, Math.min(left, viewport.clientWidth - box.width - gap)) + 'px';
    popover.style.top = (flip ? below : Math.min(above, viewport.clientHeight - box.height - verticalGap)) + 'px';
  }

  function openCard(trigger, label, content, focus = false) {
    clearTimeout(hideTimer);
    if (!popover) {
      popover = node('div', 'antipet-ghost-popover');
      popover.id = 'antipet-ghost-popover';
      popover.setAttribute('role', 'group');
      popover.addEventListener('mouseenter', () => clearTimeout(hideTimer));
      popover.addEventListener('mouseleave', scheduleClose);
      popover.addEventListener('focusout', scheduleClose);
      document.body.append(popover);
    }
    if (anchor !== trigger) anchor?.setAttribute('aria-expanded', 'false');
    anchor = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    popover.setAttribute('aria-label', label);
    popover.replaceChildren(...content);
    popover.hidden = false;
    placeCard();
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
      return res.ok;
    } catch {
      return false;
    } finally {
      dismissRequests.delete(aborter);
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
        if (task.state === 'ready') void dismiss(task);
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

  function taskCard(trigger, task, focus) {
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
    hide.addEventListener('click', async () => {
      closeCard();
      trigger.focus();
      closeCard();
      await dismiss(task);
    });
    content.push(node('div', 'antipet-ghost-hint', '点击幽灵打开对话'), hide);
    openCard(trigger, task.title, content, focus);
  }

  function addCardControls(trigger, open, hover) {
    trigger.setAttribute('aria-controls', 'antipet-ghost-popover');
    trigger.setAttribute('aria-expanded', 'false');
    if (hover) {
      trigger.addEventListener('mouseenter', () => open(false));
      trigger.addEventListener('focus', () => open(false));
    }
    trigger.addEventListener('mouseleave', scheduleClose);
    trigger.addEventListener('blur', scheduleClose);
    trigger.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      open(true);
    });
  }

  function renderLive(overlay, pane, current) {
    const tasks = snapshot?.tasks ?? [];
    const online = Boolean(snapshot);
    const key = JSON.stringify([online, tasks, current]);
    if (rendered.get(overlay) === key) return;
    rendered.set(overlay, key);
    const focused = document.activeElement;
    let restore;
    if (focused && overlay.contains(focused)) restore = focused;
    else if (anchor && overlay.contains(anchor) && popover.contains(focused)) restore = anchor;
    if (anchor && overlay.contains(anchor)) closeCard();
    overlay.dataset.bridge = online ? 'online' : 'offline';
    const lanes = [];
    for (const task of tasks.slice(0, injected.maxGhosts)) {
      const lane = element('antipet-ghost-lane');
      const trigger = button('antipet-ghost-btn');
      trigger.dataset.state = task.state;
      trigger.dataset.cid = task.conversationId;
      if (task.isBtw) trigger.dataset.btw = '1';
      if (current.includes(task.conversationId)) trigger.setAttribute('aria-current', 'true');
      trigger.setAttribute('aria-label', task.title + ' · ' + status[task.state][0]);
      trigger.append(spriteDrift());
      const badge = status[task.state][1];
      if (badge) trigger.append(node('span', 'antipet-ghost-badge', badge));
      addCardControls(trigger, (focus) => taskCard(trigger, task, focus), true);
      trigger.addEventListener('click', () => { closeCard(); jump(task, pane); });
      lane.append(trigger);
      lanes.push(lane);
    }
    if (tasks.length > injected.maxGhosts) {
      const extra = tasks.slice(injected.maxGhosts);
      const lane = element('antipet-ghost-lane');
      const trigger = button('antipet-ghost-overflow-btn', '+' + extra.length);
      trigger.setAttribute('aria-label', '更多对话 · ' + extra.length);
      const open = (focus) => {
        const options = extra.map((task) => {
          const item = button('antipet-ghost-overflow-item', task.title + ' · ' + status[task.state][0]);
          item.addEventListener('click', () => { closeCard(); jump(task, pane); });
          return item;
        });
        openCard(trigger, '更多对话', options, focus);
      };
      addCardControls(trigger, open, false);
      trigger.addEventListener('click', () => { if (anchor === trigger) closeCard(); else open(true); });
      lane.append(trigger);
      lanes.push(lane);
    }
    if (!tasks.length && (!online || !injected.hideWhenIdle)) {
      const lane = element('antipet-ghost-lane antipet-ghost-placeholder');
      lane.dataset.state = 'idle';
      lane.setAttribute('aria-label', online ? '待机' : 'Ghost Hub 离线');
      lane.append(spriteDrift(), node('span', online ? 'antipet-ghost-badge' : 'antipet-ghost-offline-dot', online ? 'Zz' : ''));
      lanes.push(lane);
    }
    overlay.replaceChildren(...lanes);
    if (restore?.dataset.cid) overlay.querySelector('[data-cid="' + restore.dataset.cid + '"]')?.focus();
    else if (restore?.className === 'antipet-ghost-overflow-btn') overlay.querySelector('.antipet-ghost-overflow-btn')?.focus();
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
    closeCard();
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

    for (const [composer, overlay] of mounted) {
      if (composers.includes(composer)) continue;
      if (anchor && overlay.contains(anchor)) closeCard();
      overlay.remove();
      mounted.delete(composer);
    }

    for (const [index, composer] of composers.entries()) {
      const overlay = mounted.get(composer) ?? createOverlay(composer);
      const pane = composer.closest('[data-pane-id], .agy-sheet, .agy-inset-shell, main') || document;
      const working = composer.querySelector('[data-testid="input-cancel-button"]')
        || pane.querySelector('[data-testid="status-loading-spinner"], [data-testid="input-cancel-button"]');
      const state = working ? 'working' : 'idle';
      if (overlay.dataset.state !== state) overlay.dataset.state = state;
      if (live) {
        const paneRoute = routeCids.length === composers.length ? [routeCids[index]] : routeCids;
        renderLive(overlay, pane, currentCids(composer, pane, paneRoute));
      }
      if (overlay.parentElement !== composer) composer.append(overlay);
      mounted.set(composer, overlay);
    }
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
    if (live) {
      document.addEventListener('pointerdown', outsideCard);
      document.addEventListener('keydown', escapeCard);
      window.addEventListener('popstate', scheduleSync);
      window.addEventListener('resize', placeCard);
      window.addEventListener('scroll', placeCard, true);
      void connect();
    }
  }

  function cleanup() {
    if (window.__antipetComposerGhostsCleanup !== cleanup) return;
    observer.disconnect();
    clearTimeout(timer);
    timer = undefined;
    document.removeEventListener('DOMContentLoaded', start);
    document.removeEventListener('visibilitychange', syncVisibility);
    if (live) {
      disconnect();
      popover?.remove();
      document.removeEventListener('pointerdown', outsideCard);
      document.removeEventListener('keydown', escapeCard);
      window.removeEventListener('popstate', scheduleSync);
      window.removeEventListener('resize', placeCard);
      window.removeEventListener('scroll', placeCard, true);
    }
    for (const overlay of mounted.values()) overlay.remove();
    mounted.clear();
    document.querySelectorAll(overlaySelector).forEach((overlay) => overlay.remove());
    delete document.documentElement.dataset.antipetHidden;
    delete window.__antipetComposerGhostsCleanup;
  }

  window.__antipetComposerGhostsCleanup = cleanup;
  document.addEventListener('visibilitychange', syncVisibility);
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
  syncVisibility();
  if (typeof ctx !== 'undefined') ctx?.onCleanup?.(cleanup);
})();
