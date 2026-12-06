import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { runComposerGhosts } from '../scripts/composer-ghosts.mjs';
import { startHub, stopHub, getHubStatus, ensureHubTokens, isHubPortUnoccupied, postHubState } from '../scripts/ghost-hub.mjs';
import { createReconciler } from '../scripts/ghost-reconcile.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const low = 'aaaaaaaa';
const high = 'bbbbbbbb';
const third = 'cccccccc';
const version = Date.now() - 1000;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(root, '.ghost-hub-test-'));
  const supportDir = path.join(dir, 'support');
  const antigravityDir = path.join(dir, 'antigravity');
  const userDir = path.join(dir, 'user');
  fs.mkdirSync(supportDir);
  fs.mkdirSync(antigravityDir);
  fs.mkdirSync(userDir);
  const env = { ANTIPET_SUPPORT_DIR: supportDir, ANTIPET_THEME_PATCH_USER_DIR: userDir, ANTIPET_SKIP_HUB_START: '1' };
  return {
    supportDir, antigravityDir, userDir, env,
    file: (name) => path.join(supportDir, name),
    write(name, data) { fs.writeFileSync(this.file(name), JSON.stringify(data)); },
    run: (...args) => runComposerGhosts(args, env),
    remove: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function network(t) {
  const server = http.createServer();
  try {
    await listen(server);
    server.close();
  } catch (err) {
    if (!['EPERM', 'EACCES'].includes(err.code)) throw err;
    t.diagnostic('Loopback sockets are denied. Running the HTTP handlers with in-process streams.');
    mockLoopback(t);
  }
}

// Keep HTTP integration tests runnable in sandboxes that disallow listen(2).
// Outside those sandboxes, all requests use real loopback sockets.
function mockLoopback(t) {
  const bound = new Map();
  let nextPort = 51000;
  const createServer = http.createServer;
  t.mock.method(http, 'createServer', (...args) => {
    const listener = args.at(-1);
    const server = createServer();
    let port;
    server.listen = (options, hostOrCallback, callback) => {
      const addr = typeof options === 'object' ? options : { port: options, host: hostOrCallback };
      assert.equal(addr.host, '127.0.0.1');
      port = addr.port || nextPort++;
      const ready = callback || hostOrCallback;
      queueMicrotask(() => {
        if (bound.has(port)) server.emit('error', Object.assign(new Error('in use'), { code: 'EADDRINUSE' }));
        else {
          bound.set(port, listener);
          ready();
        }
      });
      return server;
    };
    server.address = () => ({ port });
    server.close = (callback) => {
      bound.delete(port);
      queueMicrotask(() => callback?.());
    };
    return server;
  });
  t.mock.method(http, 'request', (options, handle) => {
    const handler = bound.get(options.port);
    const input = new PassThrough();
    const output = new PassThrough();
    const body = [];
    const req = new Writable({
      write(chunk, encoding, callback) { body.push(chunk); callback(); },
      final(callback) {
        callback();
        if (!handler) {
          req.destroy(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
          return;
        }
        input.method = options.method || 'GET';
        input.url = options.path;
        input.headers = { host: '127.0.0.1:' + options.port };
        for (const [name, value] of Object.entries(options.headers ?? {})) input.headers[name.toLowerCase()] = value;
        handler(input, res);
        input.end(Buffer.concat(body));
      },
      autoDestroy: false
    });
    const res = new Writable({
      write(chunk, encoding, callback) { output.write(chunk); callback(); },
      final(callback) { output.end(); callback(); }
    });
    res.setHeader = (name, value) => { (output.headers ??= {})[name.toLowerCase()] = value; };
    res.writeHead = (status, headers) => {
      res.headersSent = true;
      output.statusCode = status;
      for (const [name, value] of Object.entries(headers ?? {})) res.setHeader(name, value);
      handle(output);
    };
    output.on('close', () => {
      if (!res.writableEnded) res.destroy();
      req.destroy();
    });
    res.on('close', () => output.destroy());
    req.on('close', () => output.destroy());
    return req;
  });
}

function exchange(port, route, { method = 'GET', token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (token) headers['X-Antipet-Token'] = token;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers, agent: false }, (res) => {
      if (route === '/events' && res.statusCode === 200) {
        resolve(res);
      } else {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null }));
        res.on('error', reject);
      }
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function service(t, options = {}) {
  const f = options.fixture ?? fixture(t);
  const tokens = ensureHubTokens(f.supportDir);
  const hub = await startHub({ ...f, port: 0, ...options, desktopPort: options.desktopPort ?? 1 });
  t.after(async () => { await hub.close(); f.remove(); });
  const { controlToken, uiToken } = tokens;
  const get = (route = '/snapshot', config) => exchange(hub.port, route, { token: uiToken, ...config });
  const post = (route, body, token = controlToken) => exchange(hub.port, route, { method: 'POST', body, token });
  return { f, tokens, hub, get, post };
}

async function eventually(predicate, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() >= deadline) assert.fail('Condition did not become true');
    await sleep(10);
  }
}

function collect(stream) {
  const snapshots = [];
  let raw = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    raw += chunk;
    let end;
    while ((end = raw.indexOf('\n\n')) !== -1) {
      const line = raw.slice(0, end).split('\n').find((part) => part.startsWith('data: '));
      if (line) snapshots.push(JSON.parse(line.slice(6)));
      raw = raw.slice(end + 2);
    }
  });
  return snapshots;
}

test('hub enforces token scopes, Host and Origin checks, and header-only auth', async (t) => {
  await network(t);
  const { f, hub, tokens: { uiToken, controlToken }, get, post } = await service(t);
  const health = await get('/health', { token: null });
  assert.equal(health.status, 200);
  assert.deepEqual(health.data, { ok: true, service: 'antipet-ghost-hub', instanceId: hub.instanceId, port: hub.port, pid: process.pid });
  for (const name of ['hub-ui-token', 'hub-control-token', 'ghost-hub.pid']) {
    assert.equal(fs.statSync(f.file(name)).mode & 0o777, 0o600);
  }
  assert.match(uiToken, /^[a-f0-9]{48}$/);
  assert.notEqual(uiToken, controlToken);
  for (const route of ['/state', '/advisor', '/shutdown']) {
    assert.equal((await post(route, {}, uiToken)).status, 403);
  }
  for (const route of ['/snapshot', '/events']) {
    assert.equal((await get(route, { token: controlToken })).status, 403);
  }
  const dismiss = { conversationId: low, expectedState: 'ready', expectedUpdatedAtMs: version };
  assert.equal((await post('/dismiss', dismiss)).status, 403);
  assert.equal((await post('/dismiss', dismiss, uiToken)).status, 200);
  assert.equal((await get('/snapshot?token=' + uiToken, { token: null })).status, 403);
  assert.equal((await get('/snapshot', { headers: { Host: 'evil.example' } })).status, 403);
  for (const origin of ['null', 'https://evil.example', 'http://localhost.evil.example', 'http://127.0.0.1/path']) {
    assert.equal((await get('/health', { headers: { Origin: origin } })).status, 403);
  }
  for (const origin of ['http://127.0.0.1:8080', 'https://localhost', 'vscode-file://vscode-app']) {
    const headers = { Host: 'localhost:' + hub.port, Origin: origin };
    const preflight = await get('/events', { method: 'OPTIONS', token: null, headers: { ...headers } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
    assert.equal(preflight.headers['access-control-allow-headers'], 'Content-Type, X-Antipet-Token');
    const snapshot = await get('/snapshot', { headers });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.headers['access-control-allow-origin'], origin);
    assert.equal(snapshot.headers.vary, 'Origin');
  }
});

test('an unrelated listener on the hub port receives no control token', async (t) => {
  await network(t);
  const f = fixture(t);
  t.after(f.remove);
  ensureHubTokens(f.supportDir);
  const requests = [];
  let health = { ok: true, service: 'unrelated' };
  const unrelated = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers['x-antipet-token']]);
    res.writeHead(req.url === '/health' && health ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(health));
  });
  const port = await listen(unrelated);
  t.after(() => unrelated.close());
  f.write('composer-ghosts.json', { enabled: true, mode: 'live', port });
  for (const response of [health, null]) {
    health = response;
    assert.equal(await postHubState(f.supportDir, port, { conversationId: low, state: 'ready' }, { startIfUnoccupied: true }), false);
    assert.equal(await isHubPortUnoccupied(port), false);
  }
  assert.deepEqual(requests, Array.from({ length: 4 }, () => ['GET', '/health', undefined]));
  await new Promise((resolve) => unrelated.close(resolve));
  assert.equal(await isHubPortUnoccupied(port), true);
});

test('initial SSE snapshot, coalesced task and advisor pushes, sorting, purge, and disconnect', async (t) => {
  await network(t);
  const { hub, f, get, post } = await service(t);
  assert.equal(hub.reconciling, false);
  assert.equal(await postHubState(f.supportDir, hub.port, { conversationId: low, state: 'ready', updatedAtMs: version }), true);
  const stream = await get('/events');
  t.after(() => stream.destroy());
  const snapshots = collect(stream);
  await eventually(() => snapshots.length === 1);
  assert.equal(snapshots[0].desktopPetOnline, false);
  assert.equal(snapshots[0].reconcilerMode, 'hooks-and-annotations');
  assert.deepEqual(snapshots[0].tasks.map((task) => task.conversationId), [low]);
  assert.equal(hub.clientCount, 1);
  assert.equal(hub.reconciling, true);

  await Promise.all([
    post('/state', { conversationId: high, state: 'needs_input', updatedAtMs: version - 12 }),
    post('/state', { conversationId: third, state: 'ready', updatedAtMs: version + 12 }),
    post('/advisor', { conversationId: low, ctxTokens: 210000, recLabel: '建议均衡' }),
    post('/state', { conversationId: 'dddddddd', state: 'ready', updatedAtMs: Date.now() - 5 * 3600000 }),
    post('/state', { conversationId: 'eeeeeeee', state: 'background', updatedAtMs: Date.now() - 73 * 3600000 })
  ]);
  await eventually(() => snapshots.at(-1).tasks.find((task) => task.conversationId === low)?.ctxTokens === 210000);
  assert.deepEqual(snapshots.at(-1).tasks.map((task) => task.conversationId), [high, third, low]);
  assert.deepEqual(snapshots.at(-1).counts, { alerts: 3, ready: 2, active: 0, total: 3 });
  assert.ok(snapshots.at(-1).seq > snapshots[0].seq);
  assert.ok(snapshots.at(-1).generatedAtMs >= snapshots[0].generatedAtMs);
  await post('/state', { conversationId: low, isSubagent: true, state: 'idle', updatedAtMs: version + 20 });
  await eventually(() => snapshots.at(-1).tasks.length === 2);
  assert.equal(JSON.parse(fs.readFileSync(f.file('hub-advisors.json')))[low], undefined);
  await post('/state', { conversationId: low, state: 'ready', updatedAtMs: version });
  assert.equal((await get()).data.tasks.some((task) => task.conversationId === low), false);
  assert.equal(fs.statSync(f.file('hub-tasks.json')).mode & 0o777, 0o600);
  stream.destroy();
  await eventually(() => hub.clientCount === 0);
  assert.equal(hub.reconciling, false);
});

test('SSE backpressure keeps the connection and flushes only the latest pending snapshot', async (t) => {
  await network(t);
  const createServer = http.createServer;
  const frames = [];
  let blocked;
  http.createServer = (options, listener) => createServer(options, (req, res) => {
    if (req.url === '/events') {
      blocked = res;
      const write = res.write.bind(res);
      res.write = (frame) => {
        frames.push(frame);
        const writable = write(frame);
        return frames.length > 1 && writable;
      };
    }
    return listener(req, res);
  });
  t.after(() => { http.createServer = createServer; });
  const { hub, get, post } = await service(t);
  const stream = await get('/events');
  t.after(() => stream.destroy());
  const snapshots = collect(stream);
  await eventually(() => snapshots.length === 1);
  await post('/state', { conversationId: low, state: 'running' });
  const intermediate = (await get()).data;
  await post('/state', { conversationId: high, state: 'ready' });
  const latest = (await get()).data;
  assert.ok(latest.seq > intermediate.seq);
  assert.equal(frames.length, 1);
  assert.equal(hub.clientCount, 1);
  blocked.emit('drain');
  await eventually(() => snapshots.length === 2);
  assert.deepEqual(snapshots[1], latest);
  assert.equal(frames.length, 2);
});

test('hub persists only unexpired tasks and the newest advisor and dismissal records', async (t) => {
  await network(t);
  const f = fixture(t);
  const now = Date.now();
  const hour = 3600000;
  const records = (count, key) => Object.fromEntries(Array.from({ length: count }, (_, i) =>
    [key(i.toString(16).padStart(8, '0')), { updatedAtMs: now - 1000 + i }]));
  f.write('hub-tasks.json', {
    [low]: { conversationId: low, state: 'ready', updatedAtMs: now - 5 * hour },
    [high]: { conversationId: high, state: 'background', updatedAtMs: now - 73 * hour },
    [third]: { conversationId: third, state: 'idle', isSubagent: true, updatedAtMs: now - 25 * hour }
  });
  f.write('hub-advisors.json', {
    ...records(81, (id) => id),
    [low]: { updatedAtMs: now - 73 * hour }
  });
  f.write('hub-dismissed.json', {
    ...records(121, (id) => `${id}:ready`),
    [`${low}:ready`]: { updatedAtMs: now - 15 * 24 * hour },
    [`${high}:needs_input`]: { updatedAtMs: now - 15 * 24 * hour, dismissedAtMs: now }
  });
  const { get } = await service(t, { fixture: f });
  assert.deepEqual((await get()).data.tasks, []);
  const read = (name) => JSON.parse(fs.readFileSync(f.file(`hub-${name}.json`)));
  assert.deepEqual(read('tasks'), {});
  const advisors = read('advisors');
  assert.equal(Object.keys(advisors).length, 80);
  assert.equal(advisors[low], undefined);
  assert.equal(advisors['00000000'], undefined);
  assert.ok(advisors['00000050']);
  const dismissals = read('dismissed');
  assert.equal(Object.keys(dismissals).length, 120);
  assert.equal(dismissals[`${low}:ready`], undefined);
  assert.equal(dismissals['00000001:ready'], undefined);
  assert.ok(dismissals['00000078:ready']);
  assert.ok(dismissals[`${high}:needs_input`]);
});

test('dismiss does not forward an older ready ghost, and desktop absences are authoritative', async (t) => {
  await network(t);
  let state = 'ready';
  let show = true;
  const dismissals = [];
  const desktop = http.createServer(async (req, res) => {
    if (req.url === '/dismiss') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      dismissals.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks)) });
      show = false;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      tasks: show ? [{ conversationId: low, title: 'DeskPet', state }] : []
    }));
  });
  const desktopPort = await listen(desktop);
  t.after(() => desktop.close());
  const { f, get, post, tokens: { uiToken } } = await service(t, { desktopPort });
  const savedTasks = [{ conversationId: low, state: 'ready', updatedAt: version / 1000 }];
  f.write('tasks-state.json', savedTasks);
  fs.writeFileSync(f.file('bridge-token'), 'desktop-token');
  await post('/state', { conversationId: high, state: 'needs_input', updatedAtMs: version });
  await post('/advisor', { conversationId: low, ctxTokens: 178000, summaryTip: '建议交接' });
  const first = (await get()).data;
  assert.equal(first.desktopPetOnline, true);
  assert.deepEqual(first.tasks.map((task) => task.conversationId), [low]);
  assert.equal(first.tasks[0].ctxTokens, 178000);

  assert.equal(first.tasks[0].updatedAtMs, version);
  const payload = { conversationId: low, expectedState: 'ready', expectedUpdatedAtMs: first.tasks[0].updatedAtMs };
  state = 'needs_input';
  assert.equal((await post('/dismiss', payload, uiToken)).data.dismissed, false);
  assert.deepEqual(dismissals, []);
  assert.equal((await get()).data.tasks[0].state, 'needs_input');

  state = 'ready';
  assert.equal((await post('/dismiss', payload, uiToken)).data.dismissed, true);
  assert.equal(dismissals.length, 1);
  assert.equal(dismissals[0].headers['x-deskpet-token'], 'desktop-token');
  assert.deepEqual(dismissals[0].body, { conversationId: low });
  assert.deepEqual((await get()).data.tasks, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks-state.json'))), savedTasks);
  for (const name of ['advisor-state.json', 'dismissed-state.json']) {
    assert.equal(fs.existsSync(f.file(name)), false);
  }
});

test('SQLite reconciliation watches the WAL and retains the last good scan while busy', async (t) => {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    t.skip('node:sqlite requires Node 22.13 or later');
    return;
  }
  const { DatabaseSync } = await import('node:sqlite');
  const f = fixture(t);
  const file = path.join(f.antigravityDir, 'conversation_summaries.db');
  const writer = new DatabaseSync(file);
  t.after(() => { writer.close(); f.remove(); });
  writer.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT, title TEXT, parent_conversation_id TEXT,
      status TEXT, not_fully_idle INTEGER, workspace_uris TEXT
    );
    INSERT INTO conversation_summaries VALUES ('aaaaaaaa', 'before', '', 'CASCADE_RUN_STATUS_RUNNING', 0, '[]');
  `);
  const reconciler = createReconciler(f.antigravityDir);
  assert.equal((await reconciler.scan()).rows.get(low).title, 'before');
  const mainStamp = fs.statSync(file).mtimeMs;
  writer.exec("UPDATE conversation_summaries SET title = 'WAL update'");
  assert.equal(fs.statSync(file).mtimeMs, mainStamp);
  assert.equal((await reconciler.scan()).rows.get(low).title, 'WAL update');
  writer.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;');
  const busy = await reconciler.scan();
  assert.equal(busy.rows.get(low).title, 'WAL update');
  assert.equal(busy.mode, 'hooks-annotations-and-sqlite');
  writer.exec("UPDATE conversation_summaries SET title = 'unlocked'; COMMIT;");
  assert.equal((await reconciler.scan()).rows.get(low).title, 'unlocked');
});

test('standalone dismissal is versioned across restarts and annotation views clear ready ghosts', async (t) => {
  await network(t);
  const { f, get, post, hub, tokens: { uiToken } } = await service(t);
  const ready = { conversationId: low, state: 'ready', updatedAtMs: version };
  await post('/state', ready);
  const payload = { conversationId: low, expectedState: 'ready', expectedUpdatedAtMs: version };
  assert.equal((await post('/dismiss', payload, uiToken)).data.dismissed, true);
  assert.equal(fs.statSync(f.file('hub-dismissed.json')).mode & 0o777, 0o600);
  await post('/state', ready);
  assert.deepEqual((await get()).data.tasks, []);
  await hub.close();
  const restarted = await startHub({ ...f, port: 0, desktopPort: 1 });
  t.after(() => restarted.close());
  const snap = async () => (await exchange(restarted.port, '/snapshot', { token: uiToken })).data;
  const push = (body) => exchange(restarted.port, '/state', { method: 'POST', token: ensureHubTokens(f.supportDir).controlToken, body });
  assert.deepEqual((await snap()).tasks, []);
  await push({ ...ready, state: 'needs_input', updatedAtMs: version + 1 });
  assert.equal((await snap()).tasks[0].state, 'needs_input');
  const old = Date.now() - 3000;
  await push({ ...ready, updatedAtMs: old });
  assert.equal((await snap()).tasks[0].state, 'needs_input');
  await push({ ...ready, updatedAtMs: Date.now() - 2500 });
  // Advance the stored ready item using a second conversation with a view annotation.
  await push({ ...ready, conversationId: high, updatedAtMs: old });
  fs.mkdirSync(path.join(f.antigravityDir, 'annotations'));
  fs.writeFileSync(path.join(f.antigravityDir, 'annotations', high + '.pbtxt'),
    'title: "Viewed" last_user_view_time: { seconds: ' + Math.floor(Date.now() / 1000) + ' }');
  assert.deepEqual((await snap()).tasks.map((task) => task.conversationId), [low]);
  await push({ ...ready, updatedAtMs: Date.now() });
  assert.equal((await snap()).tasks[0].state, 'ready');
  await restarted.close();
});

test('live install scopes its injected token, preserves file modes, and disables before shutdown', async (t) => {
  await network(t);
  const f = fixture(t);
  t.after(f.remove);
  const spare = http.createServer();
  const port = await listen(spare);
  await new Promise((resolve) => spare.close(resolve));
  const js = path.join(f.userDir, 'custom.js');
  const css = path.join(f.userDir, 'custom.css');
  fs.writeFileSync(js, '// untouched', { mode: 0o640 });
  fs.writeFileSync(css, '/* untouched */', { mode: 0o644 });
  f.write('config.json', { autoStart: true, port: 47921 });
  assert.throws(() => f.run('on', '--mode', 'live', '--port', '47921'), { code: 'INVALID_ARGUMENT' });
  const installed = await f.run('on', '--mode', 'live', '--port', String(port), '--max-ghosts', '6', '--hide-when-idle', 'true');
  assert.equal(installed.config.maxGhosts, 6);
  assert.equal(installed.config.hideWhenIdle, true);
  const { uiToken, controlToken } = ensureHubTokens(f.supportDir);
  const script = fs.readFileSync(js, 'utf8');
  assert.ok(script.includes(uiToken));
  assert.ok(!script.includes(controlToken));
  const hub = await startHub({ ...f, daemon: true, desktopPort: 1 });
  t.after(() => hub.close());
  assert.equal((await getHubStatus(f)).running, true);
  const createRequest = http.request;
  let shutdowns = 0;
  t.mock.method(http, 'request', (options, callback) => {
    if (options.path === '/shutdown') {
      shutdowns++;
      assert.equal(JSON.parse(fs.readFileSync(f.file('composer-ghosts.json'))).enabled, false);
    }
    return createRequest(options, callback);
  });

  // A mismatched PID record must never be trusted for shutdown.
  const pid = JSON.parse(fs.readFileSync(f.file('ghost-hub.pid')));
  f.write('ghost-hub.pid', { ...pid, instanceId: 'foreign' });
  assert.equal((await stopHub(f)).running, false);
  assert.equal(shutdowns, 0);
  f.write('ghost-hub.pid', pid);
  assert.equal((await f.run('off')).enabled, false);
  assert.equal(shutdowns, 1);
  await eventually(() => !fs.existsSync(f.file('ghost-hub.pid')));
  assert.equal(await startHub({ ...f, daemon: true, desktopPort: 1 }), null);
  assert.equal(fs.readFileSync(js, 'utf8'), '// untouched');
  assert.equal(fs.readFileSync(css, 'utf8'), '/* untouched */');
  assert.equal(fs.statSync(js).mode & 0o777, 0o640);
  assert.equal(fs.statSync(css).mode & 0o777, 0o644);
});

test('frontend CLI owns desktop autostart separately from the Swift config', (t) => {
  const f = fixture(t);
  t.after(f.remove);
  const raw = '{ "autoStart": true, "port": 47921 }\n';
  fs.writeFileSync(f.file('config.json'), raw);
  const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts', 'pet-ctl.mjs'), 'frontends', ...args],
    { env: { ...process.env, ...f.env }, encoding: 'utf8' });
  assert.equal(JSON.parse(cli('status').stdout).desktopAutoStart, true);
  const result = cli('desktop-auto-start', 'off');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).desktopAutoStart, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('frontends.json'))), { desktopAutoStart: false });
  assert.equal(fs.readFileSync(f.file('config.json'), 'utf8'), raw);
});

test('selective background recovery keeps active suspended trees, hides dead ones, and respects dismissal', async (t) => {
  await network(t);
  const { f, tokens, get, post } = await service(t);
  const { uiToken } = tokens;
  const now = Date.now();
  const hour = 3_600_000;

  // A fresh background update is retained at lowest priority; stale (>72h) background expires.
  assert.equal((await post('/state', { conversationId: low, state: 'background', updatedAtMs: now - 1000 })).status, 200);
  assert.equal((await post('/state', { conversationId: high, state: 'running', updatedAtMs: now - 2000 })).status, 200);
  assert.equal((await post('/state', { conversationId: third, state: 'background', updatedAtMs: now - 73 * hour })).status, 200);
  assert.deepEqual((await get()).data.tasks.map((task) => [task.conversationId, task.state]), [
    [high, 'running'],
    [low, 'background']
  ]);

  // Dismissing a background task hides it cleanly until newer activity arrives.
  const snapBeforeDismiss = (await get()).data;
  const bgItem = snapBeforeDismiss.tasks.find((task) => task.conversationId === low);
  assert.equal((await post('/dismiss', {
    conversationId: low,
    expectedState: 'background',
    expectedUpdatedAtMs: bgItem.updatedAtMs
  }, uiToken)).data.dismissed, true);
  assert.deepEqual((await get()).data.tasks.map((task) => [task.conversationId, task.state]), [[high, 'running']]);

  // Stale running (> 2h) and stale needs_input/error (> 24h) expire cleanly.
  await Promise.all([
    post('/state', { conversationId: 'abababab', state: 'running', updatedAtMs: now - 3 * hour }),
    post('/state', { conversationId: 'cdcdcdcd', state: 'needs_input', updatedAtMs: now - 25 * hour }),
    post('/state', { conversationId: 'dddddddd', state: 'error', updatedAtMs: now - 25 * hour }),
    post('/state', { conversationId: 'eeeeeeee', state: 'running', updatedAtMs: now - 10 * 60_000 })
  ]);
  const snap = (await get()).data;
  assert.deepEqual(snap.tasks.map((task) => [task.conversationId, task.state]), [
    [high, 'running'],
    ['eeeeeeee', 'running']
  ]);

  // Reconciler recovers active not_fully_idle trees (recent root or recent/running child) as background,
  // while excluding stale (>12h quiet tree), killed, and archived rows.
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > 22 || (major === 22 && minor >= 13)) {
    const { DatabaseSync } = await import('node:sqlite');
    const dbFile = path.join(f.antigravityDir, 'conversation_summaries.db');
    const writer = new DatabaseSync(dbFile);
    t.after(() => writer.close());
    const iso = (ms) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '+00:00');
    writer.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT, title TEXT, parent_conversation_id TEXT,
        status TEXT, not_fully_idle INTEGER, workspace_uris TEXT,
        last_modified_time TEXT, killed INTEGER
      );
      INSERT INTO conversation_summaries VALUES ('11111111', 'Stale Dead BG', '', 'CASCADE_RUN_STATUS_IDLE', 1, '[]', '${iso(now - 20 * hour)}', 0);
      INSERT INTO conversation_summaries VALUES ('22222222', 'Active Child BG', '', 'CASCADE_RUN_STATUS_IDLE', 1, '[]', '${iso(now - 23 * hour)}', 0);
      INSERT INTO conversation_summaries VALUES ('2222222a', 'Running Child', '22222222', 'CASCADE_RUN_STATUS_RUNNING', 1, '[]', '${iso(now - 30_000)}', 0);
      INSERT INTO conversation_summaries VALUES ('2222222b', 'Recent Root BG', '', 'CASCADE_RUN_STATUS_IDLE', 1, '[]', '${iso(now - 2 * hour)}', 0);
      INSERT INTO conversation_summaries VALUES ('2222222c', 'Killed BG', '', 'CASCADE_RUN_STATUS_IDLE', 1, '[]', '${iso(now - 60_000)}', 1);
      INSERT INTO conversation_summaries VALUES ('33333333', 'Long Run', '', 'CASCADE_RUN_STATUS_RUNNING', 0, '[]', '${iso(now - 10 * 60_000)}', 0);
      INSERT INTO conversation_summaries VALUES ('44444444', 'Done Unviewed', '', 'CASCADE_RUN_STATUS_IDLE', 0, '[]', '${iso(now - 3 * hour)}', 0);
    `);
    const reconciler = createReconciler(f.antigravityDir);
    const localTruth = await reconciler.scan();
    const tasks = new Map([
      ['33333333', { conversationId: '33333333', state: 'running', updatedAtMs: now - 10 * 60_000 }],
      ['44444444', { conversationId: '44444444', state: 'running', updatedAtMs: now - 3 * hour }],
      ['55555555', { conversationId: '55555555', state: 'needs_input', updatedAtMs: now - 25 * hour }],
      ['66666666', { conversationId: '66666666', state: 'error', updatedAtMs: now - 25 * hour }]
    ]);
    const reconciled = reconciler.reconcile(tasks, localTruth, now);
    assert.deepEqual(reconciled.map((task) => [task.conversationId, task.state]), [
      ['33333333', 'running'],
      ['22222222', 'background'],
      ['2222222b', 'background']
    ]);
    assert.equal(reconciled.find((t) => t.conversationId === '22222222').detail, '子任务后台运行中');
    assert.equal(reconciled.find((t) => t.conversationId === '2222222b').detail, '长期挂起中');

    // Live hub snapshot with SQLite surfaces active suspended trees behind running tasks,
    // and keeps dismissed suspended trees hidden even when their child subagent is active.
    const fSql = fixture(t);
    const dbSqlFile = path.join(fSql.antigravityDir, 'conversation_summaries.db');
    const sqlWriter = new DatabaseSync(dbSqlFile);
    t.after(() => sqlWriter.close());
    sqlWriter.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT, title TEXT, parent_conversation_id TEXT,
        status TEXT, not_fully_idle INTEGER, workspace_uris TEXT,
        last_modified_time TEXT, killed INTEGER
      );
      INSERT INTO conversation_summaries VALUES ('11111111', 'Stale Dead BG', '', 'CASCADE_RUN_STATUS_IDLE', 1, '[]', '${iso(now - 20 * hour)}', 0);
      INSERT INTO conversation_summaries VALUES ('22222222', 'Active Child BG', '', 'CASCADE_RUN_STATUS_IDLE', 1, '[]', '${iso(now - 23 * hour)}', 0);
      INSERT INTO conversation_summaries VALUES ('2222222a', 'Running Child', '22222222', 'CASCADE_RUN_STATUS_RUNNING', 1, '[]', '${iso(now - 30_000)}', 0);
      INSERT INTO conversation_summaries VALUES ('33333333', 'Long Run', '', 'CASCADE_RUN_STATUS_RUNNING', 0, '[]', '${iso(now - 10 * 60_000)}', 0);
    `);
    const { get: getSql, post: postSql } = await service(t, { fixture: fSql });
    await postSql('/state', { conversationId: '33333333', state: 'running', updatedAtMs: now - 10 * 60_000 });
    const sqlSnap = (await getSql()).data;
    assert.equal(sqlSnap.reconcilerMode, 'hooks-annotations-and-sqlite');
    assert.deepEqual(sqlSnap.tasks.map((task) => [task.conversationId, task.state]), [
      ['33333333', 'running'],
      ['22222222', 'background']
    ]);
    assert.equal(sqlSnap.counts.alerts, 0);
    assert.equal(sqlSnap.counts.active, 2);
  }
});

function mockBrowser(fetch) {
  let document;
  class Element extends EventTarget {
    constructor(tagName) {
      super();
      this.tagName = tagName;
      this.children = [];
      this.dataset = {};
      this.attributes = new Map();
      this.style = { setProperty: (key, value) => { this.style[key] = value; } };
      this.className = '';
      this.textContent = '';
      this.parentElement = null;
    }

    set innerHTML(_) { assert.fail('Live ghosts must build DOM with textContent'); }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    get isConnected() { return this === document.body || Boolean(this.parentElement?.isConnected); }
    getClientRects() { return [{}]; }
    getBoundingClientRect() {
      return this.className === 'antipet-ghost-popover'
        ? { left: 0, top: 0, width: 180, height: 82 } : { left: 2, top: 12, bottom: 34, width: 22, height: 22 };
    }

    append(...nodes) {
      for (const node of nodes) {
        node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
    }

    prepend(node) {
      node.remove();
      node.parentElement = this;
      this.children.unshift(node);
    }

    remove() {
      if (!this.parentElement) return;
      const list = this.parentElement.children;
      list.splice(list.indexOf(this), 1);
      this.parentElement = null;
    }

    replaceChildren(...nodes) {
      for (const child of [...this.children]) child.remove();
      this.append(...nodes);
    }

    contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
    click() { this.dispatchEvent(new Event('click')); }
    focus() {
      if (document.activeElement === this) return;
      document.activeElement = this;
      this.dispatchEvent(new Event('focus'));
    }

    matches(selector) {
      if (selector.startsWith('.')) return this.className.split(' ').includes(selector.slice(1));
      if (selector.startsWith('#')) return false;
      const tag = selector.match(/^[a-z]+/i)?.[0];
      if (tag && this.tagName !== tag) return false;
      const attrs = [...selector.matchAll(/\[([a-z-]+)(?:([*^]?=)"([^"]+)")?\]/g)];
      return attrs.every(([, name, operator, expected]) => {
        const value = name.startsWith('data-')
          ? this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())]
          : this.getAttribute(name);
        if (!operator) return value != null;
        if (operator === '*=') return value?.includes(expected);
        return operator === '^=' ? value?.startsWith(expected) : value === expected;
      });
    }

    closest(selector) {
      if (selector.split(', ').some((part) => this.matches(part))) return this;
      return this.parentElement?.closest(selector) ?? null;
    }

    querySelectorAll(selector) {
      return this.children.flatMap((child) => [
        ...(selector.split(', ').some((part) => !part.includes(' ') && child.matches(part)) ? [child] : []),
        ...child.querySelectorAll(selector)
      ]);
    }

    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    cloneNode(deep) {
      const node = new Element(this.tagName);
      node.attributes = new Map(this.attributes);
      if (deep) node.append(...this.children.map((child) => child.cloneNode(true)));
      return node;
    }
  }

  const body = new Element('body');
  const window = Object.assign(new EventTarget(), {
    getComputedStyle: () => ({ position: 'static', visibility: 'visible' }),
    location: { pathname: '/' },
    history: { pushState: (_, __, pathname) => { window.location.pathname = pathname; } }
  });
  document = Object.assign(new EventTarget(), {
    body, documentElement: { dataset: {}, clientWidth: 200, clientHeight: 180 }, hidden: false,
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector)
  });
  const observers = [];
  const timers = new Map();
  let timerId = 0;
  let now = version;
  const globals = {
    window, document, fetch, TextDecoder, AbortController, PopStateEvent: Event,
    Date: class extends Date { static now() { return now; } },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() { this.connected = true; }
      disconnect() { this.connected = false; }
    },
    setTimeout: (callback, delay) => {
      timers.set(++timerId, { callback, delay, due: now + delay });
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id)
  };

  return {
    window, document, observers, timers,
    execute: (code) => runInNewContext(code, globals),
    advance(ms) {
      const end = now + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
        if (!next || next[1].due > end) break;
        const [id, timer] = next;
        timers.delete(id);
        now = timer.due;
        timer.callback();
      }
      now = end;
    },
    composer(cid) {
      const pane = new Element('main');
      pane.dataset.conversationId = cid;
      const composer = new Element('div');
      composer.className = 'surface-composer';
      pane.append(composer);
      body.append(pane);
      return composer;
    }
  };
}

function rendererConfig(t, ...flags) {
  const f = fixture(t);
  t.after(f.remove);
  f.run('on', '--mode', 'live', '--max-ghosts', '2', ...flags);
  return {
    script: fs.readFileSync(path.join(f.userDir, 'custom.js'), 'utf8'),
    uiToken: ensureHubTokens(f.supportDir).uiToken
  };
}

test('live composer shares a stream and safely renders tasks, overflow, and confirmed navigation', async (t) => {
  const { script, uiToken } = rendererConfig(t);
  const streams = [];
  const dismissals = [];
  const browser = mockBrowser(async (url, options) => {
    assert.equal(options.headers['X-Antipet-Token'], uiToken);
    if (url.endsWith('/dismiss')) {
      dismissals.push(JSON.parse(options.body));
      return { ok: true };
    }
    assert.equal(url, 'http://127.0.0.1:47922/events');
    const entry = { signal: options.signal };
    streams.push(entry);
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          entry.send = (text) => controller.enqueue(new TextEncoder().encode(text));
          entry.fail = () => controller.error(new Error('offline'));
          options.signal.addEventListener('abort', () => {
            try { controller.close(); } catch {}
          });
        }
      })
    };
  });
  const { document, window } = browser;
  const first = browser.composer(low);
  const split = browser.composer();
  split.parentElement.dataset.cascadeId = high;
  window.location.pathname = '/c/' + high + '+' + low;
  browser.execute(script);
  assert.equal(streams.length, 1);
  const overlay = first.querySelector('.antipet-composer-ghosts');
  assert.equal(overlay.dataset.bridge, 'offline');
  assert.ok(overlay.querySelector('.antipet-ghost-offline-dot'));
  assert.equal(overlay.getAttribute('role'), 'region');
  assert.equal(overlay.getAttribute('aria-hidden'), null);

  const untrusted = '<img src=x onerror=alert(1)>';
  const tasks = [
    { conversationId: low, state: 'ready', title: untrusted, detail: '<script>', updatedAtMs: version, ctxTokens: 210000, cacheRate: 0.83, recLabel: '建议均衡', isBtw: true },
    { conversationId: high, state: 'running', title: 'Running', updatedAtMs: version },
    { conversationId: third, state: 'ready', title: '<b>Overflow</b>', updatedAtMs: version, isBtw: true, parentId: high },
    { conversationId: '../../escape', state: 'ready', title: 'Invalid path', updatedAtMs: version }
  ];
  const stream = streams[0];
  const message = (seq, tasks) => 'event: snapshot\r\ndata: ' + JSON.stringify({ ok: true, seq, tasks }) + '\r\n\r\n';
  stream.send(message(1, tasks).slice(0, 27));
  stream.send(message(1, tasks).slice(27));
  await eventually(() => overlay.dataset.bridge === 'online');
  assert.equal(streams.length, 1);
  // With two panes open, ghosts are partitioned without duplication and each pane hides its own current conversation.
  const firstCids = [...overlay.querySelectorAll('.antipet-ghost-btn')].map((b) => b.dataset.cid);
  const splitCids = [...split.querySelectorAll('.antipet-ghost-btn')].map((b) => b.dataset.cid);
  assert.equal(firstCids.includes(low), false);
  assert.equal(splitCids.includes(high), false);
  assert.equal(firstCids.filter((cid) => splitCids.includes(cid)).length, 0);
  assert.deepEqual([...firstCids, ...splitCids].sort(), [low, high, third].sort());

  // Close the split pane and move off low/high so all 3 tasks return cleanly to the primary composer (2 visible + 1 overflow).
  split.parentElement.remove();
  delete first.parentElement.dataset.conversationId;
  window.history.pushState(null, '', '/');
  window.dispatchEvent(new Event('popstate'));
  browser.advance(250);
  assert.equal(overlay.querySelector('.antipet-ghost-overflow-btn').textContent, '+1');
  assert.equal(overlay.querySelectorAll('.antipet-ghost-btn').length, 2);
  const ready = overlay.querySelector('[data-cid="' + low + '"]');
  const running = overlay.querySelector('[data-cid="' + high + '"]');
  assert.equal(ready.dataset.cid, low);
  assert.equal(ready.dataset.state, 'ready');
  assert.equal(ready.dataset.btw, '1');
  assert.equal(running.dataset.state, 'running');

  ready.dispatchEvent(new Event('mouseenter'));
  browser.advance(400);
  assert.equal(document.querySelector('.antipet-ghost-popover'), null);
  ready.click();
  const card = document.querySelector('.antipet-ghost-popover');
  assert.equal(card.parentElement, document.body);
  assert.equal(card.querySelector('.antipet-ghost-title').textContent, untrusted);
  assert.equal(card.querySelector('img'), null);
  assert.ok(card.querySelector('[data-context="high"]'));
  assert.equal(card.style.left, '6px');
  assert.equal(card.style.top, '42px');
  assert.ok(Number.parseInt(card.style.top, 10) > ready.getBoundingClientRect().bottom);
  ready.dispatchEvent(new Event('mouseleave'));
  browser.advance(150);
  assert.equal(card.hidden, false);

  const overflow = overlay.querySelector('.antipet-ghost-overflow-btn');
  overflow.click();
  assert.match(card.querySelector('.antipet-ghost-overflow-item').textContent, /^<b>Overflow<\/b>/);
  const navigations = [];
  window.location.pathname = '/';
  window.__ag_navigate_to_conversation = (cid) => navigations.push(cid);
  // First click opens card for ready; second click jumps.
  ready.click();
  assert.deepEqual(navigations, []);
  ready.click();
  browser.advance(600);
  assert.deepEqual(navigations, [low]);
  assert.deepEqual(dismissals, []);
  delete window.__ag_navigate_to_conversation;
  const readyBtn = overlay.querySelector('[data-cid="' + low + '"]');
  readyBtn.click();
  readyBtn.click();
  assert.equal(window.location.pathname, '/c/' + low);
  browser.advance(80);
  assert.deepEqual(dismissals, []);
  const selected = document.createElement('div');
  Object.assign(selected.dataset, { testid: 'conversation-row-sidebar', selected: 'true', cascadeId: low });
  document.body.append(selected);
  browser.advance(40);
  assert.deepEqual(dismissals, [{ conversationId: low, expectedState: 'ready', expectedUpdatedAtMs: version }]);
  // Entering conversation low hides its own ghost on the composer, and leaving restores it if still present in snapshot.
  browser.advance(250);
  assert.equal(overlay.querySelector('[data-cid="' + low + '"]'), null);
  selected.remove();
  window.history.pushState(null, '', '/');
  window.dispatchEvent(new Event('popstate'));
  browser.advance(250);
  assert.ok(overlay.querySelector('[data-cid="' + low + '"]'));

  const parent = document.createElement('section');
  parent.dataset.cascadeId = high;
  const tab = document.createElement('button');
  tab.dataset.testid = 'tab-side_question__' + third;
  tab.setAttribute('role', 'tab');
  tab.addEventListener('click', () => tab.setAttribute('aria-selected', 'true'));
  parent.append(tab);
  first.parentElement.append(parent);
  overlay.querySelector('.antipet-ghost-overflow-btn').click();
  card.querySelector('.antipet-ghost-overflow-item').click();
  assert.equal(window.location.pathname, '/c/' + high);
  assert.equal(tab.getAttribute('aria-selected'), 'true');
  assert.deepEqual(dismissals.at(-1), { conversationId: third, expectedState: 'ready', expectedUpdatedAtMs: version });

  stream.send(message(2, []));
  await eventually(() => overlay.querySelector('.antipet-ghost-placeholder') !== null);
  assert.equal(overlay.dataset.bridge, 'online');
  assert.equal(overlay.querySelector('.antipet-ghost-badge').textContent, 'Zz');
  assert.equal(overlay.querySelector('.antipet-ghost-offline-dot'), null);

  const cancel = document.createElement('button');
  cancel.dataset.testid = 'input-cancel-button';
  first.append(cancel);
  stream.fail();
  await eventually(() => overlay.dataset.bridge === 'offline');
  assert.equal(overlay.dataset.state, 'working');
  assert.ok(overlay.querySelector('.antipet-ghost-offline-dot'));
  assert.ok([...browser.timers.values()].some(({ delay }) => delay === 1500));

  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  browser.advance(15000);
  assert.equal(streams.length, 1);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(streams.length, 2);

  browser.observers[0].callback();
  browser.execute(script);
  assert.equal(streams[1].signal.aborted, true);
  assert.equal(streams.length, 3);
  assert.equal(browser.observers[0].connected, false);
  assert.equal(document.querySelector('.antipet-ghost-popover'), null);
  const cleanup = window.__antipetComposerGhostsCleanup;
  cleanup();
  assert.equal(streams[2].signal.aborted, true);
  assert.equal(browser.timers.size, 0);
  assert.equal(document.querySelector('.antipet-composer-ghosts'), null);
});

test('live composer hides online idle ghosts and backs off successive connection failures', async (t) => {
  const { script } = rendererConfig(t, '--hide-when-idle', 'true');
  let requests = 0;
  let stream;
  const browser = mockBrowser(async () => {
    requests++;
    if (requests < 5) throw new Error('offline');
    return {
      ok: true,
      body: new ReadableStream({ start: (ctrl) => { stream = ctrl; } })
    };
  });
  const composer = browser.composer();
  browser.execute(script);
  for (const ms of [1500, 3000, 6000, 15000]) {
    await eventually(() => [...browser.timers.values()].some((timer) => timer.delay === ms));
    browser.advance(ms);
  }
  assert.equal(requests, 5);
  stream.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"ok":true,"seq":1,"tasks":[]}\n\n'));
  const overlay = composer.querySelector('.antipet-composer-ghosts');
  await eventually(() => overlay.dataset.bridge === 'online');
  assert.equal(overlay.children.length, 0);
  browser.window.__antipetComposerGhostsCleanup();
  stream.close();
});
