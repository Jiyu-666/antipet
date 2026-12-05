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
const defaults = { enabled: false, count: 3, placement: 'top-edge', motion: 'calm', size: 22, opacity: 0.92 };
const flags = ['--count', '4', '--motion', 'active', '--placement', 'inside', '--size', '24', '--opacity', '0.85'];
const customConfig = { enabled: true, count: 4, placement: 'inside', motion: 'active', size: 24, opacity: 0.85 };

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
