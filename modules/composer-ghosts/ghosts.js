;(() => {
  window.__antipetComposerGhostsCleanup?.();

  const injected = '__ANTIPET_GHOSTS_CONFIG__';
  const { count, placement, motion, size, opacity } = typeof injected === 'string'
    ? { count: 3, placement: 'top-edge', motion: 'calm', size: 22, opacity: 0.92 }
    : injected;
  const composerSelector = '#antigravity\\.agentSidePanelInputBox, .surface-composer';
  const overlaySelector = '[data-antipet-ghosts="1"]';
  const svgNamespace = 'http://www.w3.org/2000/svg';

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

  function createOverlay(composer) {
    const overlay = element('antipet-composer-ghosts pointer-events-none absolute inset-0');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.dataset.antipetGhosts = '1';
    overlay.dataset.placement = placement;
    overlay.dataset.motion = motion;
    if (window.getComputedStyle(composer).position === 'static') {
      overlay.dataset.anchor = '1';
    }
    overlay.style.setProperty('--ghost-size', size + 'px');
    overlay.style.setProperty('--ghost-opacity', String(opacity));

    for (let i = 0; i < count; i += 1) {
      const lane = element('antipet-ghost-lane');
      const drift = element('antipet-ghost-drift');
      const bob = element('antipet-ghost-bob');
      bob.append(sprite.cloneNode(true), element('antipet-ghost-spark'));
      drift.append(bob);
      lane.append(drift);
      overlay.append(lane);
    }
    return overlay;
  }

  const mounted = new Map();
  let timer;

  function syncComposers() {
    const visible = [...document.querySelectorAll(composerSelector)].filter((composer) => {
      if (!composer.getClientRects().length) return false;
      return window.getComputedStyle(composer).visibility === 'visible';
    });
    const surfaces = visible.filter((composer) => composer.matches('.surface-composer'));
    // Prefer the surface over its input-box wrapper, then skip nested matches.
    const candidates = visible.filter((composer) => composer.matches('.surface-composer')
      || !surfaces.some((surface) => composer.contains(surface)));
    const composers = new Set(candidates.filter((composer) => !candidates.some((ancestor) =>
      ancestor !== composer && ancestor.contains(composer))));

    for (const [composer, overlay] of mounted) {
      if (composers.has(composer)) continue;
      overlay.remove();
      mounted.delete(composer);
    }

    for (const composer of composers) {
      const overlay = mounted.get(composer) ?? createOverlay(composer);
      const pane = composer.closest('[data-pane-id], .agy-sheet, .agy-inset-shell, main') || document;
      const working = composer.querySelector('[data-testid="input-cancel-button"]')
        || pane.querySelector('[data-testid="status-loading-spinner"], [data-testid="input-cancel-button"]');
      const state = working ? 'working' : 'idle';
      if (overlay.dataset.state !== state) overlay.dataset.state = state;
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
    } else {
      delete document.documentElement.dataset.antipetHidden;
    }
  }

  const observer = new MutationObserver(scheduleSync);

  function start() {
    syncComposers();
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: false,
      attributes: false
    });
  }

  function cleanup() {
    if (window.__antipetComposerGhostsCleanup !== cleanup) return;
    observer.disconnect();
    clearTimeout(timer);
    timer = undefined;
    document.removeEventListener('DOMContentLoaded', start);
    document.removeEventListener('visibilitychange', syncVisibility);
    for (const overlay of mounted.values()) overlay.remove();
    mounted.clear();
    document.querySelectorAll(overlaySelector).forEach((overlay) => overlay.remove());
    delete document.documentElement.dataset.antipetHidden;
    delete window.__antipetComposerGhostsCleanup;
  }

  window.__antipetComposerGhostsCleanup = cleanup;
  document.addEventListener('visibilitychange', syncVisibility);
  syncVisibility();
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
  if (typeof ctx !== 'undefined') ctx?.onCleanup?.(cleanup);
})();
