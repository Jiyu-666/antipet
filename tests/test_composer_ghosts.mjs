import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { runComposerGhosts } from '../scripts/composer-ghosts.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const start = '/* ANTIPET-COMPOSER-GHOSTS:START */';
const end = '/* ANTIPET-COMPOSER-GHOSTS:END */';
const defaults = { enabled: false, count: 3, placement: 'top-edge', motion: 'calm', size: 22, opacity: 0.92, snow: false };
const flags = ['--count', '4', '--motion', 'active', '--placement', 'inside', '--size', '24', '--opacity', '0.85'];
const customConfig = { enabled: true, count: 4, placement: 'inside', motion: 'active', size: 24, opacity: 0.85, snow: false };

function fixture(t, withUserDir = true) {
  const dir = fs.mkdtempSync(path.join(root, '.composer-ghosts-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const supportDir = path.join(dir, 'support');
  const userDir = path.join(dir, 'theme-patch', 'user');
  if (withUserDir) fs.mkdirSync(userDir, { recursive: true });
  const env = { ANTIPET_SUPPORT_DIR: supportDir, ANTIPET_THEME_PATCH_USER_DIR: userDir };
  const css = path.join(userDir, 'custom.css');
  const js = path.join(userDir, 'custom.js');
  const config = path.join(supportDir, 'composer-ghosts.json');
  return {
    css, js, config, supportDir, userDir,
    run: (...args) => runComposerGhosts(args, env),
    cli: (script, ...args) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
      env: { ...process.env, ...env },
      encoding: 'utf8'
    })
  };
}

test('on preserves existing bytes, is idempotent, and off restores both files', (t) => {
  const { css, js, run } = fixture(t);
  const originalCss = Buffer.concat([
    Buffer.from('.holiday-snow-overlay { pointer-events: none !important; }\r\n\r\n/* '),
    Buffer.from([0xff]),
    Buffer.from(' */\r\n')
  ]);
  const originalJs = Buffer.from('\uFEFF// Existing user script with no trailing newline');
  fs.writeFileSync(css, originalCss);
  fs.writeFileSync(js, originalJs);

  assert.equal(run('on').installed, true);
  const installed = [css, js].map((file) => fs.readFileSync(file));
  [originalCss, originalJs].forEach((original, index) => {
    assert.deepEqual(installed[index].subarray(0, original.length), original);
    const code = installed[index].toString();
    assert.equal(code.split(start).length, 2);
    assert.equal(code.split(end).length, 2);
  });
  assert.doesNotThrow(() => new Function('ctx', 'boot', installed[1].toString()));

  run('on');
  assert.deepEqual([css, js].map((file) => fs.readFileSync(file)), installed);

  const laterCss = Buffer.from('\r\n/* user edit after the block */\r\n');
  fs.appendFileSync(css, laterCss);
  assert.equal(run('off').installed, false);
  assert.deepEqual(fs.readFileSync(css), Buffer.concat([originalCss, laterCss]));
  assert.deepEqual(fs.readFileSync(js), originalJs);
});

test('off removes files it created and restores a pre-existing empty file', (t) => {
  const { css, js, run } = fixture(t);
  fs.writeFileSync(css, '');
  run('on');
  run('off');
  run('off');
  assert.equal(fs.readFileSync(css, 'utf8'), '');
  assert.equal(fs.existsSync(js), false);
});

test('config saves options when off and refreshes generated JS when enabled', (t) => {
  const { config, css, js, run } = fixture(t);
  assert.deepEqual(run('config', ...flags).config, { ...customConfig, enabled: false });
  assert.equal(fs.existsSync(css), false);
  assert.equal(fs.existsSync(js), false);

  assert.deepEqual(run('on').config, customConfig);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), customConfig);
  assert.ok(fs.readFileSync(js, 'utf8').includes(JSON.stringify(customConfig)));

  const result = run('config', '--motion', 'still', '--count', '5');
  const expected = { ...customConfig, motion: 'still', count: 5 };
  assert.deepEqual(result.config, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), expected);
  const code = fs.readFileSync(js, 'utf8');
  assert.ok(code.includes(JSON.stringify(expected)));
  assert.equal(code.includes('__ANTIPET_GHOSTS_CONFIG__'), false);
  assert.equal(code.split(start).length, 2);
});

test('both CLIs handle custom flags and reject invalid arguments without writing', (t) => {
  const { css, js, config, cli } = fixture(t);
  const on = cli('pet-ctl.mjs', 'ghosts', 'on', ...flags);
  assert.equal(on.status, 0, on.stderr);
  assert.deepEqual(JSON.parse(on.stdout).config, customConfig);
  const files = [css, js, config];
  const before = files.map((file) => fs.readFileSync(file));

  for (const args of [
    ['--count', '6'], ['--count', '2.5'], ['--placement', 'above'], ['--motion', 'fast'],
    ['--size', '15'], ['--opacity', '1.02'], ['--opacity', 'NaN'], ['--size'], ['--unknown', '1']
  ]) {
    const result = cli('composer-ghosts.mjs', 'config', ...args);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).code, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(files.map((file) => fs.readFileSync(file)), before);
});

test('status reports config, paths and per-file installation state', (t) => {
  const { css, js, config, supportDir, userDir, run } = fixture(t);
  assert.deepEqual(run('status'), {
    ok: true, enabled: false, installed: false,
    config: defaults, paths: { supportDir, userDir, config, css, js }, blocks: { css: false, js: false }
  });
  assert.equal(fs.existsSync(supportDir), false);
  run('on');
  assert.deepEqual(run('status').blocks, { css: true, js: true });
  assert.equal(run('status').enabled, true);
  assert.equal(run('status').installed, true);

  fs.unlinkSync(css);
  assert.deepEqual(run('status').blocks, { css: false, js: true });
  assert.equal(run('status').enabled, true);
  assert.equal(run('status').installed, false);
  assert.equal(run('on').installed, true);
  run('off');
  assert.deepEqual(run('status').config, defaults);
});

test('on returns a structured error when the theme-patch user directory is missing', (t) => {
  const { userDir, supportDir, cli, run } = fixture(t, false);
  const result = cli('composer-ghosts.mjs', 'on');
  assert.equal(result.status, 1);
  const response = JSON.parse(result.stderr);
  assert.equal(response.ok, false);
  assert.equal(response.code, 'THEME_PATCH_REQUIRED');
  assert.match(response.error, /chuanban-antigravity-theme-patch/);
  assert.ok(response.error.includes(userDir));
  assert.equal(fs.existsSync(userDir), false);
  assert.equal(fs.existsSync(supportDir), false);
  assert.equal(run('status').installed, false);
});

test('an incomplete fence fails before either custom file changes', (t) => {
  const { css, js, config, run } = fixture(t);
  fs.writeFileSync(css, '/* user CSS */');
  fs.writeFileSync(js, start);
  assert.throws(() => run('on'), { code: 'INVALID_FENCE' });
  assert.equal(fs.readFileSync(css, 'utf8'), '/* user CSS */');
  assert.equal(fs.readFileSync(js, 'utf8'), start);
  assert.equal(fs.existsSync(config), false);
});

test('a config write failure restores earlier custom files in reverse order', (t) => {
  const { css, js, config, userDir, supportDir, run } = fixture(t);
  const originalCss = Buffer.from('/* user CSS */\r\n');
  fs.writeFileSync(css, originalCss);
  run('config', '--size', '24');
  const originalConfig = fs.readFileSync(config);
  const failure = Object.assign(new Error('config write failed'), { code: 'EACCES' });
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  const writes = [];
  t.mock.method(fs, 'renameSync', (source, target) => {
    writes.push(target);
    if (target === config) throw failure;
    rename(source, target);
  });
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === js) writes.push(file);
    unlink(file);
  });

  assert.throws(() => run('on'), (err) => err === failure);
  assert.deepEqual(writes, [css, js, config, js, css]);
  assert.deepEqual(fs.readFileSync(css), originalCss);
  assert.deepEqual(fs.readFileSync(config), originalConfig);
  assert.deepEqual(fs.readdirSync(userDir), ['custom.css']);
  assert.deepEqual(fs.readdirSync(supportDir), ['composer-ghosts.json']);
});

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.style = new Map();
    this.style.setProperty = this.style.set;
    this.className = '';
    this.visible = true;
    this.parentElement = null;
  }

  append(...nodes) {
    for (const node of nodes) {
      node.remove();
      this.children.push(node);
      node.parentElement = this;
    }
  }

  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  getClientRects() { return this.visible ? [{}] : []; }
  contains(node) { return this === node || this.children.some((child) => child.contains(node)); }

  matches(selector) {
    if (selector === '.surface-composer') return this.className === 'surface-composer';
    if (selector === '#antigravity\\.agentSidePanelInputBox') return this.id === 'antigravity.agentSidePanelInputBox';
    if (selector === '[data-antipet-ghosts="1"]') return this.dataset.antipetGhosts === '1';
    if (selector.startsWith('#') && !selector.includes('.') && !selector.includes('[')) return this.id === selector.slice(1);
    const testId = selector.match(/^\[data-testid="([^"]+)"\]$/);
    if (testId) return this.dataset.testid === testId[1];
    return this.tagName === selector;
  }

  closest(selector) {
    if (selector.split(', ').some((part) => this.matches(part))) return this;
    return this.parentElement?.closest(selector) ?? null;
  }

  querySelectorAll(selector) {
    const selectors = selector.split(', ');
    return this.children.flatMap((child) => [
      ...(selectors.some((part) => child.matches(part)) ? [child] : []),
      ...child.querySelectorAll(selector)
    ]);
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  cloneNode(deep) {
    const clone = new Element(this.tagName);
    clone.attributes = { ...this.attributes };
    if (deep) clone.append(...this.children.map((child) => child.cloneNode(true)));
    return clone;
  }
}

function mockBrowser() {
  const body = new Element('body');
  const listeners = new Map();
  const timers = new Map();
  const observers = [];
  let nextTimer = 0;
  const window = { getComputedStyle: () => ({ position: 'static', visibility: 'visible' }) };
  const document = {
    body,
    documentElement: new Element('html'),
    hidden: false,
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name, callback) => {
      if (listeners.get(name) === callback) listeners.delete(name);
    }
  };
  const globals = {
    window, document,
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }

      observe(target, options) { Object.assign(this, { target, options, connected: true }); }
      disconnect() { this.connected = false; }
    },
    setTimeout: (callback, delay) => {
      assert.equal(delay, 250);
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id)
  };
  return {
    window, document, observers, listeners, timers,
    execute: (code, ctx) => runInNewContext('new Function("ctx", "boot", code)(ctx, {})', { ...globals, code, ctx }),
    flush() {
      for (const [id, callback] of timers) {
        timers.delete(id);
        callback();
      }
    }
  };
}

test('installed JS mounts exact Swift sprites, tracks state and cleans up on reload', (t) => {
  const { js, run } = fixture(t);
  fs.writeFileSync(js, '// existing user comment');
  run('on', ...flags);
  const code = fs.readFileSync(js, 'utf8');
  assert.doesNotThrow(() => new Function('ctx', 'boot', code));

  const browser = mockBrowser();
  const { document, window, observers, listeners, timers } = browser;
  const composer = new Element('div');
  composer.className = 'surface-composer';
  composer.id = 'antigravity.agentSidePanelInputBox';
  const nested = new Element('div');
  nested.className = 'surface-composer';
  composer.append(nested);
  const hidden = new Element('div');
  hidden.className = 'surface-composer';
  hidden.visible = false;
  document.body.append(composer, hidden);

  let cleanup;
  browser.execute(code, { onCleanup: (callback) => { cleanup = callback; } });
  assert.equal(cleanup, window.__antipetComposerGhostsCleanup);
  assert.equal(observers.length, 1);
  const observer = observers[0];
  assert.equal(observer.target, document.body);
  assert.deepEqual({ ...observer.options }, { childList: true, subtree: true, characterData: false, attributes: false });

  const overlaySelector = '[data-antipet-ghosts="1"]';
  const overlay = composer.querySelector(overlaySelector);
  assert.equal(overlay.parentElement, composer);
  assert.equal(overlay.attributes['aria-hidden'], 'true');
  assert.equal(overlay.dataset.placement, 'inside');
  assert.equal(overlay.dataset.motion, 'active');
  assert.equal(overlay.style.get('--ghost-size'), '24px');
  assert.equal(overlay.style.get('--ghost-opacity'), '0.85');
  assert.equal(overlay.dataset.state, 'idle');
  assert.equal(document.querySelectorAll(overlaySelector).length, 1);
  const sprites = overlay.querySelectorAll('svg');
  assert.equal(sprites.length, 4);
  assert.equal(sprites[0].attributes['shape-rendering'], 'crispEdges');
  const rows = Array.from({ length: 16 }, () => Array(16).fill('.'));
  for (const rect of sprites[0].children) {
    const { x, y, width, 'data-pixel': pixel } = rect.attributes;
    rows[Number(y)].fill(pixel, Number(x), Number(x) + Number(width));
  }
  const swift = fs.readFileSync(path.join(root, 'app', 'DeskPet.swift'), 'utf8');
  const swiftRows = swift.split('case "builtin:pixel-ghost":')[1].split('default:')[0]
    .match(/"[.KWLPE]{16}"/g).map((row) => row.slice(1, -1));
  assert.deepEqual(rows.map((row) => row.join('')), swiftRows);
  assert.equal(sprites[0].children[0].attributes.width, '6');

  const cancel = new Element('button');
  cancel.dataset.testid = 'input-cancel-button';
  composer.append(cancel);
  observer.callback();
  const firstTimer = [...timers.keys()][0];
  assert.ok(firstTimer);
  for (let i = 0; i < 10; i += 1) observer.callback();
  assert.deepEqual([...timers.keys()], [firstTimer]);
  browser.flush();
  assert.equal(overlay.dataset.state, 'working');

  const wrapper = new Element('div');
  wrapper.id = 'antigravity.agentSidePanelInputBox';
  const split = new Element('div');
  split.className = 'surface-composer';
  wrapper.append(split);
  document.body.append(wrapper);
  cancel.remove();
  observer.callback();
  browser.flush();
  assert.equal(overlay.dataset.state, 'idle');
  assert.equal(split.querySelector(overlaySelector).parentElement, split);
  assert.equal(document.querySelectorAll(overlaySelector).length, 2);

  document.hidden = true;
  listeners.get('visibilitychange')();
  assert.equal(document.documentElement.dataset.antipetHidden, '1');
  observer.callback();
  browser.execute(code);
  assert.equal(observer.connected, false);
  assert.equal(timers.size, 0);
  assert.equal(overlay.parentElement, null);
  cleanup();
  assert.equal(observers[1].connected, true);
  assert.equal(document.querySelectorAll(overlaySelector).length, 2);

  window.__antipetComposerGhostsCleanup();
  assert.equal(observers[1].connected, false);
  assert.equal(listeners.size, 0);
  assert.equal(document.querySelectorAll(overlaySelector).length, 0);
  assert.equal(document.documentElement.dataset.antipetHidden, undefined);
  assert.equal(window.__antipetComposerGhostsCleanup, undefined);
});

test('a pane spinner keeps its composer working after the cancel button disappears', (t) => {
  const { js, run } = fixture(t);
  run('on');
  const browser = mockBrowser();
  const pane = new Element('main');
  const composer = new Element('div');
  composer.className = 'surface-composer';
  const cancel = new Element('button');
  cancel.dataset.testid = 'input-cancel-button';
  const spinner = new Element('div');
  spinner.dataset.testid = 'status-loading-spinner';
  composer.append(cancel);
  pane.append(composer, spinner);
  browser.document.body.append(pane);
  browser.execute(fs.readFileSync(js, 'utf8'));

  const overlay = composer.querySelector('[data-antipet-ghosts="1"]');
  assert.equal(overlay.dataset.state, 'working');
  const [observer] = browser.observers;
  cancel.remove();
  observer.callback();
  browser.flush();
  assert.equal(overlay.dataset.state, 'working');

  spinner.remove();
  observer.callback();
  browser.flush();
  assert.equal(overlay.dataset.state, 'idle');
});

test('raw JS template executes without ctx and uses defaults', () => {
  const browser = mockBrowser();
  const composer = new Element('div');
  composer.id = 'antigravity.agentSidePanelInputBox';
  browser.document.body.append(composer);
  browser.execute(fs.readFileSync(path.join(root, 'modules/composer-ghosts/ghosts.js'), 'utf8'));
  assert.equal(composer.querySelectorAll('svg').length, 3);
  const overlay = composer.querySelector('[data-antipet-ghosts="1"]');
  assert.equal(overlay.dataset.placement, 'top-edge');
  assert.equal(overlay.dataset.motion, 'calm');
  browser.window.__antipetComposerGhostsCleanup();
});

function animatedBrowser(t, config = {}, random = () => 0.5) {
  const listeners = new Map();
  const timers = new Map();
  const frames = new Map();
  const observers = [];
  const dismissals = [];
  const streams = [];
  let nextId = 0;
  let now = 0;
  let seq = 0;
  const registerEvents = (target) => Object.assign(target, {
    addEventListener(type, callback, options) {
      if (!listeners.has(target)) listeners.set(target, new Map());
      const events = listeners.get(target);
      if (!events.has(type)) events.set(type, new Set());
      const capture = options === true || Boolean(options?.capture);
      events.get(type).add({ callback, capture });
    },
    removeEventListener(type, callback, options) {
      const events = listeners.get(target);
      const callbacks = events?.get(type);
      if (!callbacks) return;
      const capture = options === true || Boolean(options?.capture);
      for (const entry of [...callbacks]) {
        if (entry.callback === callback && entry.capture === capture) callbacks.delete(entry);
      }
      if (callbacks.size === 0) events.delete(type);
      if (events.size === 0) listeners.delete(target);
    }
  });
  const fire = (target, type, fields = {}, bubbles = false) => {
    let immediateStopped = false;
    const event = {
      target, defaultPrevented: false, immediateStopped: false, ...fields,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { bubbles = false; },
      stopImmediatePropagation() { bubbles = false; immediateStopped = true; this.immediateStopped = true; }
    };
    const path = [];
    for (let el = target; el; el = el.parentElement) path.push(el);
    if (target !== document && target !== window && path.at(-1) === body) path.push(document);
    // Capture phase from outermost ancestor down to target.
    for (let i = path.length - 1; i >= 0 && !immediateStopped; i--) {
      const el = path[i];
      for (const entry of [...(listeners.get(el)?.get(type) ?? [])]) {
        if (entry.capture) {
          entry.callback(event);
          if (immediateStopped) break;
        }
      }
    }
    // Target + bubble phase.
    for (let i = 0; i < path.length && !immediateStopped; i++) {
      if (i > 0 && !bubbles) break;
      const el = path[i];
      for (const entry of [...(listeners.get(el)?.get(type) ?? [])]) {
        if (!entry.capture) {
          entry.callback(event);
          if (immediateStopped) break;
        }
      }
    }
    return event;
  };
  class AnimatedElement extends Element {
    constructor(tag) {
      super(tag);
      registerEvents(this);
    }
    get isConnected() { return this === document.body || Boolean(this.parentElement?.isConnected); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; }
    matches(selector) {
      if (selector.startsWith('.')) return this.className.split(' ').includes(selector.slice(1));
      const attr = selector.match(/^\[data-([a-z-]+)="([^"]+)"\]$/);
      if (attr) return this.dataset[attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())] === attr[2];
      return super.matches(selector);
    }
    getBoundingClientRect() {
      if (this.bounds) return this.bounds;
      if (this.matches('.antipet-ghost-btn')) {
        return { left: 100 + (ghostX(this) || 100) - 11, top: 100, bottom: 122, width: 22, height: 22 };
      }
      if (this.matches('.antipet-ghost-popover')) return { width: 140, height: 60 };
      return { left: 100, top: 95, bottom: 127, width: 440, height: 32 };
    }
    cloneNode(deep) {
      const clone = new AnimatedElement(this.tagName);
      clone.attributes = { ...this.attributes };
      if (deep) clone.append(...this.children.map((child) => child.cloneNode(true)));
      return clone;
    }
    prepend(node) {
      node.remove();
      node.parentElement = this;
      this.children.unshift(node);
    }
    replaceChildren(...nodes) {
      for (const child of [...this.children]) child.remove();
      this.append(...nodes);
    }
    click() { if (!this.disabled) return fire(this, 'click'); }
    focus() {
      if (document.activeElement === this) return;
      document.activeElement = this;
      fire(this, 'focus');
    }
    blur() {
      if (document.activeElement === this) document.activeElement = document.body;
      fire(this, 'blur');
    }
  }
  const media = registerEvents({ matches: false });
  const window = registerEvents({
    requestAnimationFrame: (callback) => (frames.set(++nextId, callback), nextId),
    cancelAnimationFrame: (id) => frames.delete(id),
    performance: { now: () => now },
    matchMedia: () => media,
    getComputedStyle: () => ({ position: 'static', visibility: 'visible' }),
    location: { pathname: '/' },
    history: { pushState: (_, __, pathname) => { window.location.pathname = pathname; } },
    dispatchEvent: (event) => fire(window, event.type)
  });
  const body = new AnimatedElement('body');
  const document = registerEvents({
    body, hidden: false, activeElement: body,
    documentElement: Object.assign(new AnimatedElement('html'), { clientWidth: 900, clientHeight: 700 }),
    createElement: (tag) => new AnimatedElement(tag),
    createElementNS: (_, tag) => new AnimatedElement(tag),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector)
  });
  let fetchDismiss = async () => ({ ok: true, json: async () => ({ dismissed: true }) });
  const fetch = async (url, options) => {
    if (url.endsWith('/dismiss')) {
      dismissals.push(JSON.parse(options.body));
      return fetchDismiss(options);
    }
    assert.ok(url.endsWith('/events'));
    return {
      ok: true,
      body: new ReadableStream({ start(controller) {
        streams.push({ controller, signal: options.signal });
        options.signal.addEventListener('abort', () => {
          try { controller.close(); } catch { /* already failed */ }
        }, { once: true });
      } })
    };
  };
  const globals = {
    window, document, fetch, TextDecoder, AbortController, PopStateEvent: Event,
    Date: class extends Date { static now() { return now; } },
    Math: Object.assign(Object.create(Math), { random }),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() { this.connected = true; }
      disconnect() { this.connected = false; }
    },
    setTimeout: (callback, delay) => (timers.set(++nextId, { callback, due: now + delay, delay }), nextId),
    clearTimeout: (id) => timers.delete(id)
  };
  const composer = () => {
    const el = new AnimatedElement('div');
    el.className = 'surface-composer';
    body.append(el);
    return el;
  };
  const first = composer();
  const script = fs.readFileSync(path.join(root, 'modules/composer-ghosts/ghosts.js'), 'utf8')
    .replace("'__ANTIPET_GHOSTS_CONFIG__'", JSON.stringify({
      ...defaults, port: 47922, uiToken: 'test-token', maxGhosts: 6, hideWhenIdle: true, ...config
    }));
  const execute = () => runInNewContext(script, globals);
  const cleanup = () => window.__antipetComposerGhostsCleanup?.();
  t.after(cleanup);
  execute();
  return {
    document, window, first, composer, frames, timers, listeners, observers, streams, dismissals, fire, execute, cleanup,
    setDismiss(handler) { fetchDismiss = handler; },
    overlay: (el = first) => el.querySelector('.antipet-composer-ghosts'),
    async snapshot(tasks) {
      streams.at(-1).controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: '
        + JSON.stringify({ ok: true, seq: ++seq, tasks }) + '\n\n'));
      await new Promise(setImmediate);
    },
    reduced(matches) { media.matches = matches; fire(media, 'change'); },
    advance(ms) {
      const end = now + ms;
      while (now < end) {
        const nextFrame = Math.min(end, now + 16);
        while (true) {
          const next = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
          if (!next || next[1].due > nextFrame) break;
          const [id, timer] = next;
          now = timer.due;
          timers.delete(id);
          timer.callback();
        }
        now = nextFrame;
        for (const [id, callback] of [...frames]) {
          if (frames.delete(id)) callback(now);
        }
      }
    }
  };
}

const ghostTask = (id, state, title = state, updatedAtMs = 100) => ({ conversationId: id, state, title, updatedAtMs });
const ghostButton = (overlay, id) => overlay.querySelector('[data-cid="' + id + '"]');
const ghostX = (trigger) => Number.parseFloat(trigger.parentElement.style.get('--ghost-x'));
const ghostEye = (trigger, key) => trigger.parentElement.style.get('--ghost-' + key);
const ghostEmote = (trigger) => trigger.querySelector('.antipet-ghost-emote');

test('live reconciliation preserves sprites, position, focus, and overflow across reordered snapshots', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', maxGhosts: 2 });
  const overlay = browser.overlay();
  const idle = overlay.querySelector('.antipet-ghost-placeholder');
  const one = ghostTask('aaaaaaaa', 'running');
  const two = ghostTask('bbbbbbbb', 'ready');
  const extra = ghostTask('cccccccc', 'background');
  await browser.snapshot([one, two, extra]);
  const trigger = ghostButton(overlay, one.conversationId);
  const art = trigger.querySelector('svg');
  const overflow = overlay.querySelector('.antipet-ghost-overflow-btn');
  assert.equal(overlay.dataset.overflow, '1');
  assert.equal(overflow.parentElement, overlay);
  assert.equal(idle.dataset.phase, 'exit');
  assert.equal(trigger.parentElement.dataset.phase, 'enter');
  browser.advance(400);
  browser.fire(trigger.parentElement, 'animationend', { animationName: 'antipet-ghost-enter' });
  assert.equal(trigger.parentElement.dataset.phase, undefined);
  assert.equal(idle.isConnected, false);
  trigger.focus();
  trigger.click();
  const card = browser.document.querySelector('.antipet-ghost-popover');
  const oldX = ghostX(trigger);
  await browser.snapshot([two, { ...one, state: 'needs_input', title: 'Updated' }, extra,
    ghostTask('dddddddd', 'error')]);
  assert.equal(ghostButton(overlay, one.conversationId), trigger);
  assert.equal(trigger.querySelector('svg'), art);
  assert.equal(trigger.dataset.state, 'needs_input');
  assert.equal(trigger.querySelector('.antipet-ghost-badge').textContent, '?');
  assert.equal(browser.document.activeElement, trigger);
  assert.equal(ghostX(trigger), oldX);
  assert.equal(card.querySelector('.antipet-ghost-title').textContent, 'Updated');
  assert.equal(overlay.querySelector('.antipet-ghost-overflow-btn'), overflow);
  assert.equal(overflow.textContent, '+2');
  browser.advance(2500);
  for (const ghost of overlay.querySelectorAll('.antipet-ghost-btn')) assert.ok(ghostX(ghost) <= 400 - 11);
});

test('an open overflow card keeps focus on the same conversation across updates', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', maxGhosts: 1 });
  const { document } = browser;
  const visible = ghostTask('aaaaaaaa', 'running');
  const one = ghostTask('bbbbbbbb', 'ready', 'First');
  const two = ghostTask('cccccccc', 'background', 'Second');
  const three = ghostTask('dddddddd', 'error', 'Third');
  await browser.snapshot([visible, one, two, three]);
  browser.overlay().querySelector('.antipet-ghost-overflow-btn').click();
  const card = document.querySelector('.antipet-ghost-popover');
  card.querySelectorAll('.antipet-ghost-overflow-item')[1].focus();

  await browser.snapshot([visible, three, one, { ...two, title: 'Updated' }]);
  assert.equal(document.activeElement, card.querySelectorAll('.antipet-ghost-overflow-item')[2]);
  assert.equal(document.activeElement.dataset.cid, two.conversationId);
  assert.match(document.activeElement.textContent, /^Updated/);

  await browser.snapshot([two, visible, three, one]);
  assert.equal(document.activeElement, card.querySelector('button'));
  assert.equal(document.activeElement.dataset.cid, visible.conversationId);
});

test('natural exits disable the trigger immediately, can be reversed, and remove it after the fade', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const overlay = browser.overlay();
  const task = ghostTask('aaaaaaaa', 'running');
  await browser.snapshot([task]);
  const trigger = ghostButton(overlay, task.conversationId);
  const lane = trigger.parentElement;
  browser.advance(500);
  await browser.snapshot([]);
  assert.equal(lane.dataset.phase, 'exit');
  assert.equal(lane.getAttribute('aria-hidden'), 'true');
  assert.equal(trigger.disabled, true);
  browser.advance(339);
  assert.equal(ghostButton(overlay, task.conversationId), trigger);
  await browser.snapshot([task]);
  assert.equal(trigger.disabled, false);
  assert.equal(lane.getAttribute('aria-hidden'), null);
  assert.equal(lane.dataset.phase, undefined);
  browser.advance(20);
  assert.equal(lane.isConnected, true);
  await browser.snapshot([]);
  browser.advance(340);
  assert.equal(overlay.children.length, 0);
  assert.equal(browser.frames.size, 0);
});

test('popover dismiss fades the card and hops even when SSE removal precedes the POST response', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const task = ghostTask('aaaaaaaa', 'error');
  await browser.snapshot([task]);
  browser.advance(400);
  const trigger = ghostButton(browser.overlay(), task.conversationId);
  trigger.click();
  const card = browser.document.querySelector('.antipet-ghost-popover');
  assert.equal(card.hidden, false);
  assert.equal(card.dataset.phase, 'open');
  let resolve;
  browser.setDismiss(() => new Promise((done) => { resolve = done; }));
  card.querySelector('.antipet-ghost-dismiss').click();
  assert.equal(card.dataset.phase, 'exit');
  assert.equal(card.inert, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(browser.dismissals, [{ conversationId: task.conversationId, expectedState: 'error', expectedUpdatedAtMs: 100 }]);
  await browser.snapshot([]);
  assert.equal(trigger.parentElement.dataset.phase, 'hop');
  assert.equal(ghostEmote(trigger).dataset.kind, 'sparkle');
  assert.equal(trigger.disabled, true);
  resolve({ ok: true, json: async () => ({ dismissed: true }) });
  browser.advance(179);
  assert.equal(card.hidden, false);
  browser.advance(1);
  assert.equal(card.hidden, true);
  browser.advance(239);
  assert.equal(trigger.isConnected, true);
  browser.advance(1);
  assert.equal(trigger.isConnected, false);
});

test('a pending dismissal uses a normal exit when the ghost moves into overflow', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', maxGhosts: 1 });
  const overlay = browser.overlay();
  const task = ghostTask('aaaaaaaa', 'error');
  await browser.snapshot([task]);
  const trigger = ghostButton(overlay, task.conversationId);
  let resolve;
  browser.setDismiss(() => new Promise((done) => { resolve = done; }));
  trigger.click();
  browser.document.querySelector('.antipet-ghost-dismiss').click();
  assert.equal(browser.dismissals.length, 1);

  await browser.snapshot([ghostTask('bbbbbbbb', 'needs_input'), task]);
  assert.equal(trigger.parentElement.dataset.phase, 'exit');
  assert.equal(ghostEmote(trigger), null);
  resolve({ ok: true, json: async () => ({ dismissed: false }) });
  browser.advance(340);
  assert.equal(trigger.isConnected, false);
  overlay.querySelector('.antipet-ghost-overflow-btn').click();
  assert.equal(browser.document.querySelector('.antipet-ghost-overflow-item').dataset.cid, task.conversationId);
});

test('ready click navigates synchronously and hops only after confirmed arrival and versioned dismissal', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const task = ghostTask('aaaaaaaa', 'ready');
  await browser.snapshot([task]);
  const trigger = ghostButton(browser.overlay(), task.conversationId);
  const nav = [];
  browser.window.__ag_navigate_to_conversation = (id) => nav.push(id);
  // First click opens card; second click jumps synchronously.
  trigger.click();
  assert.deepEqual(nav, []);
  assert.equal(browser.document.querySelector('.antipet-ghost-popover').hidden, false);
  trigger.click();
  assert.deepEqual(nav, [task.conversationId]);
  browser.advance(80);
  assert.equal(browser.dismissals.length, 0);
  assert.notEqual(trigger.parentElement.dataset.phase, 'hop');
  browser.window.location.pathname = '/c/' + task.conversationId;
  browser.advance(40);
  await new Promise(setImmediate);
  assert.equal(browser.dismissals.length, 1);
  assert.equal(trigger.parentElement.dataset.phase, 'hop');
  assert.ok(ghostEmote(trigger));
  browser.window.location.pathname = '/c/bbbbbbbb';
  await browser.snapshot([{ ...task, updatedAtMs: 101, state: 'error' }]);
  assert.equal(ghostButton(browser.overlay(), task.conversationId), trigger);
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.dataset.state, 'error');
  browser.advance(450);
  assert.equal(trigger.isConnected, true);
  browser.setDismiss(async () => ({ ok: true, json: async () => ({ dismissed: false }) }));
  trigger.click();
  browser.document.querySelector('.antipet-ghost-dismiss').click();
  await new Promise(setImmediate);
  assert.equal(trigger.isConnected, true);
  assert.equal(trigger.parentElement.dataset.phase, undefined);
});

test('running cruises while alerts converge into separate center targets', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const overlay = browser.overlay();
  const task = ghostTask('aaaaaaaa', 'running');
  await browser.snapshot([task]);
  const running = ghostButton(overlay, task.conversationId);
  browser.advance(16);
  const start = ghostX(running);
  browser.advance(1100);
  assert.ok(Math.abs(ghostX(running) - start) > 30);
  browser.advance(1800);
  assert.ok(ghostX(running) < 440 * 0.32);
  const alerts = [task, ghostTask('bbbbbbbb', 'error'), ghostTask('cccccccc', 'needs_input')];
  await browser.snapshot([{ ...task, state: 'needs_input' }, ...alerts.slice(1)]);
  browser.advance(6300);
  const positions = alerts.map(({ conversationId }) => ghostX(ghostButton(overlay, conversationId))).sort((a, b) => a - b);
  for (const [i, x] of positions.entries()) {
    assert.ok(x >= 440 * 0.32 && x <= 440 * 0.68, String(positions));
    if (i) assert.ok(x - positions[i - 1] >= 22, String(positions));
  }
});

test('a narrow track widens the alert band and keeps sprites as large as the track allows', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', maxGhosts: 5 });
  const overlay = browser.overlay();
  const tasks = ['needs_input', 'running', 'background', 'ready', 'error', 'running']
    .map((state, index) => ghostTask('aaaaaaaa-' + index, state));
  await browser.snapshot(tasks);
  for (const [composerWidth, trackWidth, spriteSize] of [[240, 200, 22], [150, 110, 17.6]]) {
    overlay.bounds = { left: 100, top: 95, bottom: 127, height: 32, width: composerWidth };
    browser.advance(400);
    assert.equal(Number.parseFloat(overlay.style.get('--ghost-width')), spriteSize);
    for (let i = 0; i < 30; i++) {
      browser.advance(100);
      const positions = tasks.slice(0, 5).map((task) => ghostX(ghostButton(overlay, task.conversationId)));
      const ordered = [...positions].sort((a, b) => a - b);
      assert.ok(ordered.every((x, index) => index === 0 || x - ordered[index - 1] >= spriteSize), String(positions));
      assert.ok(ordered[0] >= spriteSize / 2 && ordered.at(-1) <= trackWidth - spriteSize / 2, String(positions));
      if (i > 12) {
        assert.ok(positions[0] < trackWidth * 0.32 && positions[4] > trackWidth * 0.68, String(positions));
        assert.ok(Math.abs((positions[0] + positions[4]) / 2 - trackWidth / 2) <= 10, String(positions));
      }
    }
  }
});

test('pointer approach brakes roaming, tracks gaze, and keeps the open card attached', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const task = ghostTask('aaaaaaaa', 'running');
  await browser.snapshot([task]);
  const trigger = ghostButton(browser.overlay(), task.conversationId);
  browser.advance(640);
  let x = ghostX(trigger);
  browser.fire(browser.document, 'pointermove', { clientX: 100 + x - 28, clientY: 117 });
  browser.advance(160);
  assert.ok(Math.abs(ghostX(trigger) - x) < 6);
  assert.equal(ghostEye(trigger, 'look-x'), '-1');
  assert.equal(ghostEye(trigger, 'look-y'), '1');
  x = ghostX(trigger);
  browser.fire(browser.document, 'pointermove', { clientX: 100 + x + 7, clientY: 111 });
  browser.fire(trigger, 'mouseenter');
  browser.advance(440);
  assert.equal(browser.document.querySelector('.antipet-ghost-popover'), null);
  assert.ok(Math.abs(ghostX(trigger) - x) < 4);
  assert.equal(trigger.parentElement.dataset.hovered, '1');
  assert.equal(ghostEye(trigger, 'look-x'), '1');
  trigger.click();
  const card = browser.document.querySelector('.antipet-ghost-popover');
  assert.equal(card.hidden, false);
  assert.equal(card.style.left, 100 + ghostX(trigger) - 70 + 'px');
  browser.fire(browser.document, 'pointerdown', { target: browser.document.body });
  browser.fire(browser.window, 'blur');
  assert.equal(card.dataset.phase, 'exit');
  browser.advance(600);
  assert.equal(card.hidden, true);
  assert.ok(Math.abs(ghostX(trigger) - x) > 12);
});

test('animation frames measure the popover only when its ghost anchor changes rendered x', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', maxGhosts: 1 });
  const overlay = browser.overlay();
  const task = ghostTask('aaaaaaaa', 'running');
  await browser.snapshot([task, ghostTask('bbbbbbbb', 'background')]);
  const trigger = ghostButton(overlay, task.conversationId);
  overlay.querySelector('.antipet-ghost-overflow-btn').click();
  const card = browser.document.querySelector('.antipet-ghost-popover');
  const measure = t.mock.method(card, 'getBoundingClientRect').mock;
  browser.advance(16);
  const start = ghostX(trigger);
  browser.advance(624);
  assert.notEqual(ghostX(trigger), start);
  assert.equal(measure.callCount(), 0);

  trigger.click();
  measure.resetCalls();
  const movingX = ghostX(trigger);
  browser.advance(16);
  assert.notEqual(ghostX(trigger), movingX);
  assert.equal(measure.callCount(), 1);

  browser.advance(2000);
  measure.resetCalls();
  const brakedX = ghostX(trigger);
  browser.advance(160);
  assert.equal(ghostX(trigger), brakedX);
  assert.equal(measure.callCount(), 0);
});

test('approaching ghosts keep their spacing and pause to exchange pixel emotes', async (t) => {
  const browser = animatedBrowser(t, { count: 2 });
  const overlay = browser.overlay();
  const [a, b] = overlay.querySelectorAll('.antipet-ghost-btn');
  for (let i = 0; i < 250 && !ghostEmote(a); i++) {
    browser.advance(16);
    assert.ok(ghostX(b) - ghostX(a) >= 27.49);
  }
  assert.equal(ghostEmote(a)?.tagName, 'span');
  assert.equal(ghostEmote(b)?.tagName, 'span');
  const contact = [ghostX(a), ghostX(b)];
  browser.advance(160);
  assert.deepEqual([ghostX(a), ghostX(b)], contact);
  assert.equal(ghostEye(a, 'look-x'), '1');
  assert.equal(ghostEye(b, 'look-x'), '-1');
  assert.equal(overlay.querySelectorAll('svg').length, 2);
  browser.advance(1000);
  assert.equal(ghostEmote(a), null);
  assert.equal(ghostEmote(b), null);
  assert.ok(ghostX(b) - ghostX(a) > contact[1] - contact[0]);
  browser.advance(3500);
  assert.equal(ghostEmote(a), null);
});

test('active cruises about 1.6 times as fast and ambient eyes blink and return to sleepy', (t) => {
  const calm = animatedBrowser(t, { count: 1 });
  const active = animatedBrowser(t, { count: 1, motion: 'active' });
  const a = calm.overlay().querySelector('.antipet-ghost-btn');
  const b = active.overlay().querySelector('.antipet-ghost-btn');
  for (const browser of [calm, active]) browser.advance(16);
  const start = ghostX(a);
  for (const browser of [calm, active]) browser.advance(1100);
  const ratio = Math.abs((ghostX(b) - start) / (ghostX(a) - start));
  assert.ok(ratio > 1.5 && ratio < 1.7);
  assert.equal(ghostEye(a, 'eye-scale-y'), '0.55');
  calm.advance(3814);
  assert.equal(ghostEye(a, 'eye-scale-y'), '0.1');
  calm.advance(130);
  assert.equal(ghostEye(a, 'eye-scale-y'), '0.55');
});

test('typing glances down per composer and resets two seconds after the last input', (t) => {
  const browser = animatedBrowser(t, { count: 1, motion: 'active' });
  const split = browser.composer();
  browser.observers[0].callback();
  browser.advance(250);
  const editor = browser.document.createElement('textarea');
  browser.first.append(editor);
  const overlay = browser.overlay();
  const trigger = overlay.querySelector('.antipet-ghost-btn');
  assert.equal(browser.fire(editor, 'keydown', { key: 'a', metaKey: true }, true).defaultPrevented, false);
  assert.equal(overlay.dataset.typing, undefined);
  assert.equal(browser.fire(editor, 'keydown', { key: 'a' }, true).defaultPrevented, false);
  assert.equal(overlay.dataset.typing, '1');
  assert.equal(overlay.dataset.typingPulse, '1');
  assert.equal(ghostEye(trigger, 'look-y'), '1');
  assert.equal(browser.overlay(split).dataset.typing, undefined);
  browser.advance(1500);
  browser.fire(editor, 'input', {}, true);
  assert.equal(overlay.dataset.typingPulse, '2');
  browser.advance(1999);
  assert.equal(overlay.dataset.typing, '1');
  assert.equal(ghostEye(trigger, 'look-y'), '1');
  browser.advance(1);
  assert.equal(overlay.dataset.typing, undefined);
  assert.equal(ghostEye(trigger, 'look-y'), '0');
});

test('task context menus poke while task left click jumps and idle or ambient clicks poke', async (t) => {
  const live = animatedBrowser(t, { mode: 'live', hideWhenIdle: false });
  const idleLane = live.overlay().querySelector('.antipet-ghost-placeholder');
  const idle = idleLane.querySelector('.antipet-ghost-btn');
  idle.click();
  assert.equal(idleLane.dataset.poke, '1');
  assert.ok(ghostEmote(idle));
  assert.equal(live.fire(idle, 'contextmenu').defaultPrevented, true);
  assert.equal(idleLane.dataset.poke, '2');
  await live.snapshot([]);
  assert.equal(live.overlay().querySelector('.antipet-ghost-placeholder'), idleLane);
  assert.equal(idle.querySelector('.antipet-ghost-offline-dot'), null);
  live.advance(650);
  assert.equal(idleLane.dataset.poke, undefined);
  assert.equal(ghostEmote(idle), null);
  const task = ghostTask('aaaaaaaa', 'running');
  await live.snapshot([task]);
  const trigger = ghostButton(live.overlay(), task.conversationId);
  const nav = [];
  live.window.__ag_navigate_to_conversation = (id) => nav.push(id);
  assert.equal(live.fire(trigger, 'contextmenu').defaultPrevented, true);
  assert.ok(ghostEmote(trigger));
  assert.equal(live.document.querySelector('.antipet-ghost-popover'), null);
  assert.deepEqual(nav, []);
  trigger.click();
  assert.deepEqual(nav, []);
  assert.equal(live.document.querySelector('.antipet-ghost-popover').hidden, false);
  trigger.click();
  assert.deepEqual(nav, [task.conversationId]);
  const ambient = animatedBrowser(t, { count: 1 });
  const top = ambient.overlay().querySelector('.antipet-ghost-btn');
  top.click();
  assert.ok(ghostEmote(top));
  assert.equal(ambient.fire(top, 'contextmenu').defaultPrevented, true);
  assert.equal(top.parentElement.dataset.poke, '2');
  const inside = animatedBrowser(t, { count: 1, placement: 'inside' });
  assert.equal(inside.overlay().querySelector('button'), null);
  const sprite = inside.overlay().querySelector('svg');
  assert.equal(inside.fire(sprite, 'contextmenu', {}, true).defaultPrevented, false);
  assert.equal(inside.overlay().querySelector('.antipet-ghost-emote'), null);
});

test('one adaptive frame loop serves all overlays and pauses for hidden, reduced, and still motion', (t) => {
  const browser = animatedBrowser(t);
  const split = browser.composer();
  browser.observers[0].callback();
  browser.advance(250);
  browser.advance(340);
  assert.equal(browser.frames.size + browser.timers.size, 1);
  assert.equal(browser.overlay().dataset.roaming, '1');
  assert.equal(browser.overlay(split).dataset.roaming, '1');
  browser.reduced(true);
  assert.equal(browser.frames.size, 0);
  assert.equal(browser.timers.size, 0);
  assert.equal(browser.overlay().dataset.roaming, undefined);
  assert.equal(browser.overlay().children.length, 2);
  assert.deepEqual(browser.overlay(split).children.map((el) => el.style.get('--ghost-slot')), ['0.5']);
  browser.reduced(false);
  assert.equal(browser.frames.size, 1);
  browser.document.hidden = true;
  browser.fire(browser.document, 'visibilitychange');
  assert.equal(browser.frames.size, 0);
  assert.equal(browser.timers.size, 0);
  browser.document.hidden = false;
  browser.fire(browser.document, 'visibilitychange');
  assert.equal(browser.frames.size, 1);
  const still = animatedBrowser(t, { motion: 'still' });
  assert.equal(still.frames.size, 0);
  assert.equal(still.timers.size, 0);
  assert.equal(still.overlay().children[0].dataset.phase, undefined);
  assert.equal(still.overlay().children[0].style.get('--ghost-slot'), '0.25');
});

test('adaptive cadence throttles roaming frames, caches layout bounds, and steps aurora colors', (t) => {
  const browser = animatedBrowser(t, { count: 1, motion: 'calm' });
  const overlay = browser.overlay();
  const rectCalls = t.mock.method(overlay, 'getBoundingClientRect').mock;
  const rafCalls = t.mock.method(browser.window, 'requestAnimationFrame').mock;
  browser.advance(16);
  rectCalls.resetCalls();
  rafCalls.resetCalls();
  browser.advance(1000);
  assert.ok(rafCalls.callCount() <= 20, 'expected throttled RAF count, got ' + rafCalls.callCount());
  assert.ok(rectCalls.callCount() <= 4, 'expected cached bounds reads, got ' + rectCalls.callCount());
  const reaction = overlay.querySelector('.antipet-ghost-reaction');
  const firstColor = reaction.style.get('--antipet-ghost-aurora');
  assert.ok(firstColor && firstColor.startsWith('#'));
  browser.advance(6000);
  assert.notEqual(reaction.style.get('--antipet-ghost-aurora'), firstColor);
});

test('compositor glide runs smoothly when pointer is far and yields instantly when pointer approaches', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', motion: 'calm' });
  const task = ghostTask('cccccccc', 'running');
  await browser.snapshot([task]);
  const trigger = ghostButton(browser.overlay(), task.conversationId);
  const lane = trigger.parentElement;
  browser.advance(16);
  assert.equal(lane.dataset.positioned, '1');
  assert.equal(lane.dataset.gliding, undefined);
  browser.advance(32);
  assert.equal(lane.dataset.gliding, '1');
  assert.match(lane.style.transform, /^translate3d\(/);
  const farX = ghostX(trigger);
  browser.fire(browser.document, 'pointermove', { clientX: 100 + farX, clientY: 112 });
  browser.advance(16);
  assert.equal(lane.dataset.gliding, undefined);
  browser.fire(browser.document, 'pointermove', { clientX: 10, clientY: 400 });
  browser.advance(160);
  assert.equal(lane.dataset.gliding, '1');
  assert.notEqual(ghostX(trigger), farX);
});

test('unmount and cleanup release every listener, animation frame, timer, and live request', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const split = browser.composer();
  const ready = ghostTask('aaaaaaaa', 'ready');
  const error = ghostTask('bbbbbbbb', 'error');
  await browser.snapshot([ready, error]);
  browser.advance(400);
  const overlay = browser.overlay();
  browser.fire(split, 'input');
  const splitOverlay = browser.overlay(split);
  split.remove();
  browser.observers[0].callback();
  browser.advance(250);
  assert.equal(splitOverlay.parentElement, null);
  assert.equal(browser.listeners.has(split), false);
  const readyTrigger = ghostButton(overlay, ready.conversationId);
  const errorTrigger = ghostButton(overlay, error.conversationId);
  errorTrigger.click();
  const card = browser.document.querySelector('.antipet-ghost-popover');
  browser.fire(browser.first, 'input');
  browser.fire(readyTrigger, 'contextmenu');
  browser.window.__ag_navigate_to_conversation = () => {};
  readyTrigger.click();
  readyTrigger.click();
  const stream = browser.streams[0];
  stream.controller.error(new Error('offline'));
  await new Promise(setImmediate);
  assert.equal(card.dataset.phase, 'exit');
  assert.equal(readyTrigger.parentElement.dataset.phase, 'exit');
  for (const delay of [40, 180, 250, 340, 650, 1500, 2000]) {
    assert.ok([...browser.timers.values()].some((timer) => timer.delay === delay), 'timer: ' + delay);
  }
  assert.equal(browser.frames.size, 1);
  browser.cleanup();
  assert.equal(stream.signal.aborted, true);
  assert.equal(browser.observers[0].connected, false);
  assert.equal(browser.frames.size, 0);
  assert.equal(browser.timers.size, 0);
  assert.equal(browser.listeners.size, 0);
  assert.equal(browser.overlay(), null);
  assert.equal(browser.document.querySelector('.antipet-ghost-popover'), null);
  browser.advance(10000);
  assert.equal(browser.streams.length, 1);
});

test('snow CLI flag configures snow layer, catching snow hats, shake-off, and native snow detection', async (t) => {
  const { js, run, cli } = fixture(t);
  assert.equal(run('on', '--snow', 'true').config.snow, true);
  assert.ok(fs.readFileSync(js, 'utf8').includes('"snow":true'));
  const bad = cli('composer-ghosts.mjs', 'config', '--snow', 'maybe');
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stderr).code, 'INVALID_ARGUMENT');

  const snowBrowser = animatedBrowser(t, { count: 1, snow: true }, () => 0.1);
  const overlay = snowBrowser.overlay();
  assert.equal(overlay.tagName, 'nav');
  const snowLayer = overlay.querySelector('.antipet-snow-layer');
  assert.ok(snowLayer);
  assert.equal(snowLayer.querySelectorAll('.antipet-snowflake').length, 12);
  const trigger = overlay.querySelector('.antipet-ghost-btn');
  const lane = trigger.parentElement;

  snowBrowser.advance(12000);
  assert.equal(lane.dataset.snowHat, '1');
  assert.ok(lane.querySelector('.antipet-ghost-snowcap'));
  assert.equal(ghostEmote(trigger)?.dataset.kind, 'snow');
  assert.equal(ghostEye(trigger, 'look-y'), '-1');

  snowBrowser.fire(trigger, 'mouseenter');
  assert.equal(lane.dataset.snowHat, undefined);
  assert.equal(lane.querySelector('.antipet-ghost-snowcap'), null);
  assert.ok(lane.dataset.snowShake);
  assert.equal(ghostEmote(trigger)?.dataset.kind, 'snow');
  snowBrowser.advance(450);
  assert.equal(lane.dataset.snowShake, undefined);

  // Even when config.snow is false, Antigravity's native holiday snow overlay triggers snow behaviors.
  const nativeBrowser = animatedBrowser(t, { count: 1, snow: false }, () => 0.9);
  assert.equal(nativeBrowser.overlay().querySelector('.antipet-snow-layer'), null);
  const holiday = nativeBrowser.document.createElement('div');
  holiday.dataset.testid = 'holiday-snow-overlay';
  nativeBrowser.document.body.append(holiday);
  nativeBrowser.observers[0].callback();
  nativeBrowser.advance(250);
  nativeBrowser.advance(22000);
  const nativeLane = nativeBrowser.overlay().querySelector('.antipet-ghost-lane');
  const nativeTrigger = nativeLane.querySelector('.antipet-ghost-btn');
  assert.equal(nativeLane.dataset.snowHat, '1');
  assert.equal(nativeBrowser.fire(nativeTrigger, 'contextmenu').defaultPrevented, true);
  assert.equal(nativeLane.dataset.snowHat, undefined);
  assert.equal(ghostEmote(nativeTrigger)?.dataset.kind, 'snow');
});

test('current conversation ghosts soft-fade out, hide from overflow, show idle, and re-emerge on leave', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', maxGhosts: 1, hideWhenIdle: false });
  const overlay = browser.overlay();
  const running = ghostTask('aaaaaaaa', 'running', 'First');
  const second = ghostTask('bbbbbbbb', 'needs_input', 'Second');
  await browser.snapshot([running, second]);
  browser.advance(400);
  const trigger = ghostButton(overlay, running.conversationId);
  const lane = trigger.parentElement;
  assert.ok(overlay.querySelector('.antipet-ghost-overflow-btn'));

  // Clicking a running ghost opens card, second click navigates and softly fades it out on arrival.
  browser.window.__ag_navigate_to_conversation = (id) => {
    browser.window.location.pathname = '/c/' + id;
  };
  trigger.click();
  trigger.click();
  assert.equal(lane.dataset.phase, 'self-fade');
  assert.equal(trigger.disabled, true);
  // Second task promotes from overflow onto the track instead of staying hidden.
  assert.ok(ghostButton(overlay, second.conversationId));
  assert.equal(overlay.querySelector('.antipet-ghost-overflow-btn'), null);

  browser.advance(340);
  assert.equal(lane.isConnected, false);

  // Switching to the second conversation fades out second and brings first back.
  browser.window.location.pathname = '/c/' + second.conversationId;
  browser.fire(browser.window, 'popstate');
  browser.advance(250);
  assert.equal(ghostButton(overlay, second.conversationId).parentElement.dataset.phase, 'self-fade');
  const returned = ghostButton(overlay, running.conversationId);
  assert.ok(returned);
  assert.equal(returned.parentElement.dataset.phase, 'enter');

  // Filtering all active tasks via current shows idle placeholder (and excludes current from overflow).
  browser.advance(340);
  browser.window.location.pathname = '/c/' + running.conversationId + '+' + second.conversationId;
  browser.fire(browser.window, 'popstate');
  browser.advance(250);
  const placeholder = overlay.querySelector('.antipet-ghost-placeholder');
  assert.ok(placeholder);
  assert.equal(placeholder.dataset.phase, 'enter');

  // Leaving both conversations brings the ghosts back smoothly.
  browser.window.location.pathname = '/c/cccccccc';
  browser.fire(browser.window, 'popstate');
  browser.advance(250);
  assert.ok(ghostButton(overlay, running.conversationId));
  assert.equal(overlay.querySelector('.antipet-ghost-overflow-btn').textContent, '+1');
});

test('hover never opens card; click opens with content-aware backdrop and second click or card click jumps', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const overlay = browser.overlay();
  const one = ghostTask('aaaaaaaa', 'running', 'One');
  const two = ghostTask('bbbbbbbb', 'error', 'Two');
  await browser.snapshot([one, two]);
  const trigA = ghostButton(overlay, one.conversationId);
  const trigB = ghostButton(overlay, two.conversationId);
  const nav = [];
  browser.window.__ag_navigate_to_conversation = (id) => nav.push(id);

  // Hovering or right-clicking interacts without opening a popover card.
  browser.fire(trigA, 'mouseenter');
  browser.advance(600);
  assert.equal(browser.document.querySelector('.antipet-ghost-popover'), null);
  browser.fire(trigA, 'contextmenu');
  browser.advance(300);
  assert.equal(browser.document.querySelector('.antipet-ghost-popover'), null);
  assert.deepEqual(nav, []);

  // First left-click opens on empty page -> backdrop="clear" without jumping yet.
  trigA.click();
  const card = browser.document.querySelector('.antipet-ghost-popover');
  assert.equal(card.hidden, false);
  assert.equal(card.dataset.backdrop, 'clear');
  assert.equal(card.querySelector('.antipet-ghost-title').textContent, 'One');
  assert.deepEqual(nav, []);

  // Clicking a different ghost switches the open card; visible page content -> backdrop="busy".
  const prose = browser.document.createElement('div');
  prose.className = 'prose';
  prose.textContent = 'Model response content';
  browser.document.body.append(prose);
  trigB.click();
  assert.equal(card.querySelector('.antipet-ghost-title').textContent, 'Two');
  assert.equal(card.dataset.backdrop, 'busy');
  assert.deepEqual(nav, []);

  // Non-empty composer text -> backdrop="composing".
  const editor = browser.document.createElement('textarea');
  editor.value = 'draft reply';
  browser.first.append(editor);
  await browser.snapshot([{ ...one }, { ...two, title: 'Two Updated' }]);
  assert.equal(card.dataset.backdrop, 'composing');

  // Second left-click on the same ghost jumps and closes the card.
  trigB.click();
  assert.deepEqual(nav, [two.conversationId]);
  assert.equal(card.dataset.phase, 'exit');
  browser.advance(200);
  assert.equal(card.hidden, true);

  // Clicking the opened task card body also jumps.
  trigA.click();
  assert.equal(card.hidden, false);
  card.click();
  assert.deepEqual(nav, [two.conversationId, one.conversationId]);
});

test('typing avoidance dims overlay for composer and external question inputs and dodges caret X', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const overlay = browser.overlay();
  const tasks = [ghostTask('aaaaaaaa', 'running'), ghostTask('bbbbbbbb', 'ready')];
  await browser.snapshot(tasks);
  browser.advance(200);

  // External ask_question "Other" input positioned right above the composer overlay.
  const questionInput = browser.document.createElement('input');
  questionInput.bounds = { left: 100, top: 68, bottom: 90, width: 300, height: 22 };
  questionInput.value = 'custom answer near center';
  questionInput.selectionStart = 20; // 100 + 10 + 20 * 7.5 = 260 -> local avoidX = 160
  browser.document.body.append(questionInput);
  questionInput.focus();
  browser.fire(questionInput, 'focusin', {}, true);
  browser.fire(questionInput, 'input', {}, true);
  assert.equal(overlay.dataset.avoiding, 'overlap');

  browser.advance(2400);
  // Still focused with non-empty text -> remains avoiding and keeps ghosts outside [114, 206] where space permits.
  assert.equal(overlay.dataset.avoiding, 'overlap');
  const positions = tasks.map((task) => ghostX(ghostButton(overlay, task.conversationId)));
  const ordered = [...positions].sort((a, b) => a - b);
  assert.ok(ordered[1] - ordered[0] >= 22);
  assert.ok(positions.every((x) => x <= 114 || x >= 206), 'expected dodge away from 160, got ' + positions);

  // Focus out clears avoidance immediately.
  questionInput.blur();
  browser.fire(questionInput, 'focusout', {}, true);
  assert.equal(overlay.dataset.avoiding, undefined);

  // Typing inside the composer sets data-avoiding="near" and clears after 2.2s if emptied.
  const composerInput = browser.document.createElement('textarea');
  composerInput.bounds = { left: 100, top: 100, bottom: 130, width: 320, height: 30 };
  composerInput.value = 'x';
  composerInput.selectionStart = 1;
  browser.first.append(composerInput);
  composerInput.focus();
  browser.fire(composerInput, 'keydown', { key: 'x' }, true);
  assert.equal(overlay.dataset.avoiding, 'near');
  composerInput.value = '';
  composerInput.selectionStart = 0;
  browser.advance(2199);
  assert.equal(overlay.dataset.avoiding, 'near');
  browser.advance(1);
  assert.equal(overlay.dataset.avoiding, undefined);
});

test('right-click completely suppresses Copy menu and cleans up any injected custom context menu', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  await browser.snapshot([ghostTask('aaaaaaaa', 'running')]);
  const trigger = ghostButton(browser.overlay(), 'aaaaaaaa');
  const menu = browser.document.createElement('div');
  menu.id = 'ag-custom-context-menu';
  const submenu = browser.document.createElement('div');
  submenu.id = 'ag-custom-context-submenu';
  browser.document.body.append(menu, submenu);

  const down = browser.fire(trigger, 'pointerdown', { button: 2 }, true);
  assert.equal(down.defaultPrevented, true);
  const ctx = browser.fire(trigger, 'contextmenu', { button: 2 }, true);
  assert.equal(ctx.defaultPrevented, true);
  assert.equal(ctx.immediateStopped, true);
  await new Promise(setImmediate);
  assert.equal(menu.isConnected, false);
  assert.equal(submenu.isConnected, false);
  assert.ok(ghostEmote(trigger));
});

test('drag-and-drop moves carrier past 6px threshold, suppresses click, and supports fly and fade return', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live' });
  const nav = [];
  browser.window.__ag_navigate_to_conversation = (id) => nav.push(id);
  const task = ghostTask('aaaaaaaa', 'running');
  await browser.snapshot([task]);
  browser.advance(400);
  const trigger = ghostButton(browser.overlay(), task.conversationId);
  const lane = trigger.parentElement;

  // Sub-threshold (< 6px) move does not start drag and leaves click functional.
  browser.fire(trigger, 'pointerdown', { button: 0, pointerId: 1, clientX: 200, clientY: 110 });
  browser.fire(browser.document, 'pointermove', { pointerId: 1, clientX: 203, clientY: 112 });
  assert.equal(lane.dataset.dragging, undefined);
  assert.equal(browser.document.querySelector('.antipet-ghost-carrier'), null);
  browser.fire(browser.document, 'pointerup', { pointerId: 1, clientX: 203, clientY: 112 });
  trigger.click();
  trigger.click();
  assert.deepEqual(nav, [task.conversationId]);
  browser.advance(200);

  // Drag >= 6px with fly-back return.
  browser.window.__antipetGhostReturnMode = 'fly';
  browser.fire(trigger, 'pointerdown', { button: 0, pointerId: 2, clientX: 200, clientY: 110 });
  browser.fire(browser.document, 'pointermove', { pointerId: 2, clientX: 250, clientY: 60 });
  assert.equal(lane.dataset.dragging, '1');
  const flyCarrier = browser.document.querySelector('.antipet-ghost-carrier');
  assert.ok(flyCarrier);
  assert.equal(flyCarrier.dataset.state, 'running');
  assert.match(flyCarrier.style.transform, /translate3d\(/);
  browser.fire(browser.document, 'pointerup', { pointerId: 2, clientX: 250, clientY: 60 });
  // Trailing click is suppressed right after drag (neither opens card nor jumps).
  trigger.click();
  assert.equal(nav.length, 1);
  assert.equal(browser.document.querySelector('.antipet-ghost-popover').hidden, true);
  browser.advance(1200);
  assert.equal(flyCarrier.isConnected, false);
  assert.equal(lane.dataset.dragging, undefined);
  assert.equal(ghostEmote(trigger)?.dataset.kind, 'sparkle');

  // Drag >= 6px with fade-teleport return.
  browser.advance(400);
  browser.window.__antipetGhostReturnMode = 'fade';
  browser.fire(trigger, 'pointerdown', { button: 0, pointerId: 3, clientX: 200, clientY: 110 });
  browser.fire(browser.document, 'pointermove', { pointerId: 3, clientX: 280, clientY: 200 });
  const fadeCarrier = browser.document.querySelector('.antipet-ghost-carrier');
  assert.ok(fadeCarrier);
  browser.fire(browser.document, 'pointerup', { pointerId: 3, clientX: 280, clientY: 200 });
  assert.equal(fadeCarrier.dataset.phase, 'teleport-out');
  browser.advance(280);
  assert.equal(fadeCarrier.isConnected, false);
  assert.equal(lane.dataset.dragging, undefined);
  assert.equal(lane.dataset.phase, 'enter');
  assert.ok(ghostEmote(trigger));
  delete browser.window.__antipetGhostReturnMode;

  // Cleanup mid-drag removes any active carrier without leaks.
  browser.fire(trigger, 'pointerdown', { button: 0, pointerId: 4, clientX: 200, clientY: 110 });
  browser.fire(browser.document, 'pointermove', { pointerId: 4, clientX: 240, clientY: 80 });
  assert.ok(browser.document.querySelector('.antipet-ghost-carrier'));
  browser.cleanup();
  assert.equal(browser.document.querySelector('.antipet-ghost-carrier'), null);
});

test('multi-composer partitioning splits ghosts across panes without duplicates and returns them on close', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', hideWhenIdle: false });
  const mainOverlay = browser.overlay();
  const tasks = [
    ghostTask('aaaaaaaa', 'running', 'One'),
    ghostTask('bbbbbbbb', 'ready', 'Two'),
    ghostTask('cccccccc', 'needs_input', 'Three'),
    ghostTask('dddddddd', 'background', 'Four')
  ];
  await browser.snapshot(tasks);
  browser.advance(400);
  assert.equal(mainOverlay.querySelectorAll('.antipet-ghost-btn').length, 4);

  // Open side composer -> tasks partition cleanly with zero duplicates and soft fade-out on main.
  const side = browser.composer();
  browser.observers[0].callback();
  browser.advance(250);
  const sideOverlay = browser.overlay(side);
  const mainCids = mainOverlay.querySelectorAll('.antipet-ghost-btn')
    .filter((btn) => btn.parentElement.dataset.phase !== 'self-fade')
    .map((btn) => btn.dataset.cid);
  const sideCids = sideOverlay.querySelectorAll('.antipet-ghost-btn')
    .map((btn) => btn.dataset.cid);
  assert.equal(mainCids.length, 2);
  assert.equal(sideCids.length, 2);
  assert.equal(new Set([...mainCids, ...sideCids]).size, 4);
  const departing = mainOverlay.querySelectorAll('.antipet-ghost-lane')
    .filter((lane) => lane.dataset.phase === 'self-fade');
  assert.equal(departing.length, 2);
  for (const btn of sideOverlay.querySelectorAll('.antipet-ghost-btn')) {
    assert.equal(btn.parentElement.dataset.phase, 'enter');
  }

  // Closing side composer returns those ghosts smoothly to main.
  browser.advance(340);
  side.remove();
  browser.observers[0].callback();
  browser.advance(250);
  assert.equal(mainOverlay.querySelectorAll('.antipet-ghost-btn').length, 4);

  // With 0 tasks, idle placeholder appears ONLY on primary composer even when side is open.
  const side2 = browser.composer();
  browser.observers[0].callback();
  browser.advance(250);
  await browser.snapshot([]);
  browser.advance(340);
  assert.ok(mainOverlay.querySelector('.antipet-ghost-placeholder'));
  assert.equal(browser.overlay(side2).querySelector('.antipet-ghost-placeholder'), null);
});

test('background suspended ghosts look tired at rest, act shy near the pointer, and blush on hover', async (t) => {
  const browser = animatedBrowser(t, { mode: 'live', hideWhenIdle: false });
  const overlay = browser.overlay();
  await browser.snapshot([ghostTask('bbbbbbbb', 'background', 'Long Running Teamwork')]);
  browser.advance(400);

  const lane = overlay.querySelectorAll('.antipet-ghost-lane').find((el) => el.dataset.state === 'background');
  const btn = lane?.querySelector('.antipet-ghost-btn');
  assert.ok(lane);
  assert.match(btn.getAttribute('aria-label'), /挂起/);
  assert.equal(ghostEye(btn, 'eye-scale-y'), '0.42');

  // Pointer approaching ~36px to the right triggers shy mode: looks away/down, leans away, blushes.
  const box = overlay.getBoundingClientRect();
  const gx = ghostX(btn);
  const cy = box.bottom - 5 - 11;
  browser.fire(browser.document, 'pointermove', { clientX: box.left + gx + 36, clientY: cy });
  browser.advance(20);
  assert.equal(lane.dataset.shy, '1');
  assert.equal(ghostEye(btn, 'look-x'), '-1');
  assert.equal(ghostEye(btn, 'look-y'), '1');
  assert.match(lane.style.transform, /rotate\(-4\.5deg\)/);

  // Moving pointer directly onto the ghost clears shy shrink, peeks eyes open slightly, and emits blush emote.
  browser.fire(browser.document, 'pointermove', { clientX: box.left + gx, clientY: cy });
  browser.advance(20);
  assert.equal(lane.dataset.hovered, '1');
  assert.equal(lane.dataset.shy, undefined);
  assert.equal(ghostEye(btn, 'eye-scale-y'), '0.62');
  assert.equal(ghostEmote(btn)?.dataset.kind, 'blush');

  // CSS defines shy/tired styling and zzz/blush emotes.
  const css = fs.readFileSync(path.join(root, 'modules', 'composer-ghosts', 'ghosts.css'), 'utf8');
  assert.match(css, /\[data-state="background"\]\[data-shy="1"\]/);
  assert.match(css, /\.antipet-ghost-emote\[data-kind="zzz"\]/);
  assert.match(css, /\.antipet-ghost-emote\[data-kind="blush"\]/);
});
