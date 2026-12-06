#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReconciler, validCid } from './ghost-reconcile.mjs';

export const DEFAULT_HUB_PORT = 47922;
const script = fileURLToPath(import.meta.url);
const service = 'antipet-ghost-hub';
const host = '127.0.0.1';
const allowedOrigin = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?|vscode-file:\/\/vscode-app)$/i;
const priorities = new Map(['needs_input', 'error', 'ready', 'running', 'background'].map((state, i) => [state, i + 1]));
const hour = 3_600_000;
const advisorLifetime = 72 * hour;
const healthTimeout = 45;
const connectionRefused = Symbol('connection refused');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const validPort = (port) => Number.isInteger(port) && port >= 1025 && port <= 65535;
const validToken = (token) => /^[0-9a-f]{48}$/.test(token);

export function getSupportDir(env = process.env) {
  return path.resolve(env.ANTIPET_SUPPORT_DIR || env.DESKPET_SUPPORT_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'DeskPet'));
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

export function writePrivateJson(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function getDesktopPort(supportDir) {
  const port = Number(readJson(path.join(supportDir, 'config.json'))?.port);
  return validPort(port) ? port : 47921;
}

function hubConfig(supportDir) {
  return readJson(path.join(supportDir, 'composer-ghosts.json'));
}

export function liveHubPort(supportDir) {
  const config = hubConfig(supportDir);
  const port = config?.port ?? DEFAULT_HUB_PORT;
  return config?.enabled === true && config.mode === 'live' && validPort(port) && port !== getDesktopPort(supportDir) ? port : null;
}

function readToken(supportDir, name) {
  try { return fs.readFileSync(path.join(supportDir, name), 'utf8').trim(); }
  catch { return ''; }
}

function createToken(supportDir, name) {
  const file = path.join(supportDir, name);
  const temp = `${file}.${randomUUID()}.tmp`;
  if (!fs.existsSync(file)) {
    try {
      fs.writeFileSync(temp, randomBytes(24).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
      fs.linkSync(temp, file);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  if (!fs.lstatSync(file).isFile()) throw new Error(`Invalid ${name} file`);
  const token = readToken(supportDir, name);
  if (!validToken(token)) throw new Error(`Invalid ${name}`);
  fs.chmodSync(file, 0o600);
  return token;
}

export function ensureHubTokens(supportDir) {
  fs.mkdirSync(supportDir, { recursive: true });
  const controlToken = createToken(supportDir, 'hub-control-token');
  const uiToken = createToken(supportDir, 'hub-ui-token');
  if (uiToken === controlToken) throw new Error('Hub tokens must be distinct');
  return { controlToken, uiToken };
}

function request(port, route, { payload, token, tokenHeader = 'X-Antipet-Token', timeout = 220, parse = true, onRefused = null } = {}) {
  return new Promise((resolve) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const headers = token ? { [tokenHeader]: token } : {};
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request({ host, port, path: route, method: body ? 'POST' : 'GET', headers, agent: false }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300 || !parse) {
        res.destroy();
        resolve(!parse && res.statusCode >= 200 && res.statusCode < 300);
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 2_000_000) req.destroy();
      });
      res.on('error', () => resolve(null));
      res.on('close', () => resolve(null));
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch { resolve(null); }
      });
    });
    const timer = setTimeout(() => req.destroy(), timeout);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (err) => resolve(err.code === 'ECONNREFUSED' ? onRefused : null));
    req.end(body);
  });
}

function probeHub(port) {
  // Only a refused connection indicates a vacant port. An HTTP error or timeout does not.
  return request(port, '/health', { timeout: healthTimeout, onRefused: connectionRefused });
}

export async function isHubPortUnoccupied(port) {
  return (await probeHub(port)) === connectionRefused;
}

function pidFile(supportDir) {
  return path.join(supportDir, 'ghost-hub.pid');
}

export async function getHubStatus({ supportDir = getSupportDir(), port } = {}) {
  const file = pidFile(supportDir);
  const pid = readJson(file);
  port ??= pid?.port ?? hubConfig(supportDir)?.port ?? DEFAULT_HUB_PORT;
  if (!validPort(port)) return { ok: true, running: false, port };
  const health = await probeHub(port);
  const currentPid = readJson(file);
  if (health?.ok === true && health.service === service && health.port === port
      && typeof health.instanceId === 'string' && Number.isInteger(health.pid)
      && (!fs.existsSync(file) || (health.instanceId === currentPid?.instanceId && port === currentPid.port && health.pid === currentPid.pid))) {
    return { ...health, running: true };
  }
  return { ok: true, running: false, port };
}

export async function stopHub({ supportDir = getSupportDir(), port } = {}) {
  const status = await getHubStatus({ supportDir, port });
  if (!status.running) return status;
  const token = readToken(supportDir, 'hub-control-token');
  const result = validToken(token) && await request(status.port, '/shutdown', { token, payload: { instanceId: status.instanceId } });
  if (result?.ok !== true) throw new Error('Ghost Hub shutdown was not accepted');
  for (let i = 0; i < 30; i++) {
    const current = await getHubStatus({ supportDir, port: status.port });
    if (current.instanceId !== status.instanceId) return current;
    await pause(40);
  }
  throw new Error('Ghost Hub did not shut down');
}

export function spawnHub({ supportDir = getSupportDir(), env = process.env, bootstrapState } = {}) {
  const childEnv = { ...process.env, ...env, ANTIPET_SUPPORT_DIR: supportDir };
  if (bootstrapState) childEnv.ANTIPET_HUB_BOOTSTRAP_STATE = JSON.stringify(bootstrapState);
  const child = spawn(process.execPath, [script], { env: childEnv, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

export async function launchHub({ supportDir = getSupportDir(), env = process.env } = {}) {
  const port = liveHubPort(supportDir);
  if (!port) throw new Error('Enable Composer Ghosts in live mode before starting its hub');
  const current = await getHubStatus({ supportDir });
  if (current.running) {
    if (current.port !== port) throw new Error(`Ghost Hub is already running on port ${current.port}`);
    return current;
  }
  if (!await isHubPortUnoccupied(port)) {
    const status = await getHubStatus({ supportDir, port });
    if (status.running) return status;
    throw new Error(`Ghost Hub port ${port} is occupied`);
  }
  spawnHub({ supportDir, env });
  for (let i = 0; i < 40 && liveHubPort(supportDir) === port; i++) {
    await pause(50);
    const status = await getHubStatus({ supportDir, port });
    if (status.running) return status;
  }
  throw new Error(`Ghost Hub did not start on port ${port}`);
}

export async function postHubState(supportDir, port, payload, { startIfUnoccupied = false } = {}) {
  const health = await probeHub(port);
  if (health === connectionRefused && startIfUnoccupied && liveHubPort(supportDir) === port) {
    spawnHub({ supportDir, bootstrapState: payload });
  }
  if (health?.service !== service || !payload) return false;
  const token = readToken(supportDir, 'hub-control-token');
  if (!validToken(token)) return false;
  return request(port, '/state', { token, payload, parse: false });
}

function text(value) {
  return typeof value === 'string' ? value.slice(0, 1024) : '';
}

function time(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function compactTask(obj, updatedAtMs) {
  return {
    conversationId: obj.conversationId,
    state: obj.state,
    updatedAtMs,
    title: text(obj.title),
    project: text(obj.project),
    detail: text(obj.detail),
    isBtw: obj.isBtw === true,
    parentId: validCid(obj.parentId) ? obj.parentId : '',
    parentTitle: text(obj.parentTitle)
  };
}

function compactAdvisor(obj) {
  return {
    ctxTokens: Math.max(0, Number(obj.ctxTokens) || 0),
    maxCtxTokens: Math.max(0, Number(obj.maxCtxTokens) || 0),
    cacheRate: Math.min(1, Math.max(0, Number(obj.cacheRate) || 0)),
    recTier: text(obj.recTier),
    recLabel: text(obj.recLabel),
    severity: text(obj.severity),
    summaryTip: text(obj.summaryTip)
  };
}

function authMatches(supplied, expected) {
  return typeof supplied === 'string' && validToken(supplied)
    && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (Number(req.headers['content-length']) > 32 * 1024) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32 * 1024) return null;
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const obj = JSON.parse(Buffer.concat(chunks));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

function loadMap(file) {
  return new Map(Object.entries(readJson(file) ?? {}).filter(([, value]) => value && typeof value === 'object'));
}

function expiredTask({ state, isSubagent, updatedAtMs }, now) {
  const age = now - time(updatedAtMs, 0);
  if (isSubagent) return age > 24 * hour;
  if (state === 'background') return age > 72 * hour;
  if (state === 'ready') return age > 4 * hour;
  if (state === 'running') return age > 2 * hour;
  if (state === 'needs_input' || state === 'error') return age > 24 * hour;
  return false;
}

function pruneTable(table, expired, limit, timestamp = (entry) => entry.updatedAtMs) {
  const { entries } = table;
  const size = entries.size;
  for (const [key, value] of entries) {
    if (expired(value)) entries.delete(key);
  }
  if (entries.size > limit) {
    const sorted = [...entries].sort(([, a], [, b]) => timestamp(b) - timestamp(a));
    for (const [key] of sorted.slice(limit)) entries.delete(key);
  }
  return entries.size !== size;
}

// Programmatic starts can supply ephemeral ports and fixture paths. The daemon
// always derives its port from live config and checks it again after binding.
export async function startHub({
  supportDir = getSupportDir(),
  port,
  deskpetPort,
  desktopPort,
  antigravityDir = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity'),
  reconcileIntervalMs = 3000,
  daemon = false
} = {}) {
  port = daemon ? liveHubPort(supportDir) : (port ?? hubConfig(supportDir)?.port ?? DEFAULT_HUB_PORT);
  if (daemon && port === null) return null;
  const nativePort = () => desktopPort ?? deskpetPort ?? getDesktopPort(supportDir);
  if ((!validPort(port) && !(port === 0 && !daemon)) || port === nativePort()) {
    throw new Error('Ghost Hub requires its own port between 1025 and 65535');
  }
  if (daemon) {
    const current = await getHubStatus({ supportDir });
    if (current.running || liveHubPort(supportDir) !== port) return null;
  }

  const { controlToken, uiToken } = ensureHubTokens(supportDir);
  const instanceId = randomUUID();
  const startedAt = Date.now();
  const clients = new Map();
  const connectedAt = new Map();
  const table = (name) => {
    const file = path.join(supportDir, `hub-${name}.json`);
    return { entries: loadMap(file), save() { writePrivateJson(file, Object.fromEntries(this.entries)); } };
  };
  const tasks = table('tasks');
  const advisors = table('advisors');
  const dismissed = table('dismissed');
  const reconciler = createReconciler(antigravityDir);
  let snapshot;
  let signature;
  let desktop;
  let localTruth;
  let refreshPromise;
  let dirtyDuringRefresh = false;
  let debounce;
  let reconcileTimer;
  let pingTimer;
  let closing;
  let accepting = false;
  const sockets = new Set();

  function pruneState(now, ...changed) {
    const dismissTime = (entry) => time(entry.dismissedAtMs, time(entry.updatedAtMs, 0));
    const dirty = new Set(changed);
    // Bound long-lived hook states as well as records with a fixed lifetime.
    if (pruneTable(tasks, (entry) => expiredTask(entry, now), 2000)) dirty.add(tasks);
    if (pruneTable(advisors, (entry) => now - time(entry.updatedAtMs, 0) > advisorLifetime, 80)) dirty.add(advisors);
    if (pruneTable(dismissed, (entry) => now - dismissTime(entry) > 14 * 24 * hour, 120, dismissTime)) dirty.add(dismissed);
    for (const table of dirty) table.save();
  }

  async function desktopStatus() {
    const target = nativePort();
    if (target === port || !validPort(target)) return null;
    const status = await request(target, '/status');
    return status?.ok === true && Array.isArray(status.tasks) ? { port: target, tasks: status.tasks } : null;
  }

  function desktopTasks(status, now) {
    const saved = readJson(path.join(supportDir, 'tasks-state.json'), []);
    const versions = new Map(Array.isArray(saved) ? saved.filter((item) => item).map((t) => [t.conversationId, t]) : []);
    const next = new Map();
    const items = status.tasks.filter((t) => validCid(t?.conversationId) && priorities.has(t.state) && t.isSubagent !== true);
    const result = items.map((item, index) => {
      const cid = item.conversationId;
      const stored = versions.get(cid);
      const hook = tasks.entries.get(cid);
      const previous = connectedAt.get(cid);
      // Swift /status lacks timestamps. Its persisted record uses Unix seconds.
      const fallback = previous?.state === item.state ? previous.updatedAtMs : now - index;
      const updatedAtMs = time(item.updatedAtMs,
        time(stored?.state === item.state ? stored.updatedAt * 1000 : 0,
          time(hook?.state === item.state ? hook.updatedAtMs : 0, fallback)));
      const task = { ...compactTask(item, updatedAtMs), ...compactAdvisor(item) };
      next.set(cid, task);
      return task;
    });
    connectedAt.clear();
    for (const entry of next) connectedAt.set(...entry);
    return result;
  }

  function buildSnapshot(now) {
    const base = desktop ? desktopTasks(desktop, now) : reconciler.reconcile(tasks.entries, localTruth, now);
    const saved = desktop ? readJson(path.join(supportDir, 'advisor-state.json'), []) : [];
    const advisorTimes = new Map(Array.isArray(saved) ? saved.filter((item) => item).map((a) => [a.conversationId, a.updatedAt * 1000]) : []);
    const visible = [];
    const counts = { alerts: 0, ready: 0, active: 0, total: 0 };
    for (const item of base) {
      const { conversationId: cid, state, updatedAtMs } = item;
      const local = tasks.entries.get(cid);
      if (local?.isSubagent || expiredTask(item, now)
          || updatedAtMs <= (dismissed.entries.get(`${cid}:${state}`)?.updatedAtMs ?? 0)) continue;
      const advisor = advisors.entries.get(cid);
      const useAdvisor = advisor?.updatedAtMs > Math.max(now - advisorLifetime, advisorTimes.get(cid) || 0)
        && !(local?.state === 'idle' && local.updatedAtMs >= advisor.updatedAtMs);
      visible.push({
        ...item,
        title: item.title || item.project || `对话 ${cid.slice(0, 8)}`,
        ...(useAdvisor ? compactAdvisor(advisor) : {})
      });
      counts.total++;
      if (priorities.get(state) <= 3) counts.alerts++;
      else counts.active++;
      if (state === 'ready') counts.ready++;
    }
    visible.sort((a, b) => priorities.get(a.state) - priorities.get(b.state) || b.updatedAtMs - a.updatedAtMs);
    return { desktopPetOnline: Boolean(desktop), reconcilerMode: desktop ? 'desktop-pet' : localTruth.mode, counts, tasks: visible };
  }

  function dropClient(res) {
    const client = clients.get(res);
    if (!client) return;
    clients.delete(res);
    clearTimeout(client.stallTimer);
    if (client.onDrain) res.off('drain', client.onDrain);
    if (!clients.size) {
      clearTimeout(debounce);
      debounce = undefined;
      clearInterval(reconcileTimer);
      clearInterval(pingTimer);
      reconcileTimer = pingTimer = undefined;
    }
  }

  function writeEvent(res, client, frame, heartbeat = false) {
    if (res.destroyed || res.writableEnded) {
      dropClient(res);
      return;
    }
    if (client.draining) {
      if (!heartbeat) client.pendingFrame = frame;
      return;
    }
    // A false return still queues this frame. Wait for drain before writing again.
    if (res.write(frame)) return;
    client.draining = true;
    client.stallTimer = setTimeout(() => {
      dropClient(res);
      res.destroy();
    }, 5000);
    client.onDrain = () => {
      clearTimeout(client.stallTimer);
      client.onDrain = undefined;
      client.draining = false;
      const pending = client.pendingFrame;
      client.pendingFrame = undefined;
      if (pending) writeEvent(res, client, pending);
    };
    res.once('drain', client.onDrain);
  }

  function publish() {
    const now = Date.now();
    pruneState(now);
    const data = buildSnapshot(now);
    const key = JSON.stringify(data);
    if (key === signature) return;
    signature = key;
    snapshot = { ok: true, seq: (snapshot?.seq ?? 0) + 1, generatedAtMs: now, ...data };
    const event = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
    for (const [res, client] of clients) writeEvent(res, client, event);
  }

  async function refresh() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      desktop = await desktopStatus();
      if (!desktop) {
        connectedAt.clear();
        localTruth = await reconciler.scan();
      }
      if (!closing) publish();
    })();
    try { await refreshPromise; }
    finally {
      refreshPromise = undefined;
      if (dirtyDuringRefresh) {
        dirtyDuringRefresh = false;
        schedule();
      }
    }
  }

  function schedule() {
    if (!clients.size || closing || debounce) return;
    if (refreshPromise) {
      dirtyDuringRefresh = true;
      return;
    }
    debounce = setTimeout(() => {
      debounce = undefined;
      if (clients.size) void refresh().catch(() => {});
    }, 35);
  }

  function addClient(res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform' });
    res.on('close', () => dropClient(res));
    res.on('error', () => {
      dropClient(res);
      res.destroy();
    });
    const client = { draining: false };
    clients.set(res, client);
    writeEvent(res, client, `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    if (clients.size === 1 && !reconcileTimer) {
      reconcileTimer = setInterval(() => void refresh().catch(() => {}), reconcileIntervalMs);
      pingTimer = setInterval(() => {
        for (const [res, client] of clients) writeEvent(res, client, ': ping\n\n', true);
      }, 25_000);
    }
  }

  function saveState(body) {
    const now = Date.now();
    const cid = body.conversationId;
    const task = tasks.entries.get(cid);
    const updatedAtMs = time(body.updatedAtMs, now);
    if (task && !expiredTask(task, now)
        && (updatedAtMs < task.updatedAtMs || (updatedAtMs === task.updatedAtMs && task.state === 'idle'))) return;
    const removing = body.isSubagent === true || body.state === 'idle';
    tasks.entries.set(cid, removing
      ? { conversationId: cid, state: 'idle', updatedAtMs, isSubagent: body.isSubagent === true }
      : compactTask(body, updatedAtMs));
    if (removing && advisors.entries.delete(cid)) pruneState(now, tasks, advisors);
    else pruneState(now, tasks);
  }

  async function dismiss(body) {
    const { conversationId: cid, expectedState: state, expectedUpdatedAtMs: version } = body;
    // Wait out a poll already in progress so the verification starts after the click.
    if (refreshPromise) await refreshPromise;
    await refresh();
    if (closing) return false;
    const current = snapshot.tasks.find((task) => task.conversationId === cid);
    if (current?.state !== state || current.updatedAtMs !== version) return false;
    const now = Date.now();
    dismissed.entries.set(`${cid}:${state}`, { updatedAtMs: version, dismissedAtMs: now });
    pruneState(now, dismissed);
    publish();
    const local = tasks.entries.get(cid);
    if (desktop?.tasks.some((task) => task?.conversationId === cid && task.state === state)
        && !(local && local.state !== state && local.updatedAtMs >= version)) {
      const token = readToken(supportDir, 'bridge-token');
      if (token) await request(desktop.port, '/dismiss', { token, tokenHeader: 'X-DeskPet-Token', payload: { conversationId: cid } });
    }
    schedule();
    return true;
  }

  async function handle(req, res) {
    const { method, headers } = req;
    if (headers.host !== `${host}:${port}` && headers.host !== `localhost:${port}`) return json(res, 403, { ok: false });
    if (headers.origin !== undefined) {
      if (!allowedOrigin.test(headers.origin)) return json(res, 403, { ok: false });
      res.setHeader('Access-Control-Allow-Origin', headers.origin);
      res.setHeader('Vary', 'Origin');
    }
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Antipet-Token'
      });
      return res.end();
    }
    if (!accepting) return json(res, 503, { ok: false });
    const route = req.url.split('?')[0];
    if (method === 'GET' && route === '/health') return json(res, 200, { ok: true, service, instanceId, port, pid: process.pid });
    const uiRoute = (method === 'GET' && ['/snapshot', '/events'].includes(route)) || (method === 'POST' && route === '/dismiss');
    const controlRoute = method === 'POST' && ['/state', '/advisor', '/shutdown'].includes(route);
    if (!uiRoute && !controlRoute) return json(res, 404, { ok: false });
    if (!authMatches(headers['x-antipet-token'], uiRoute ? uiToken : controlToken)) return json(res, 403, { ok: false });
    if (method === 'GET') {
      await refresh();
      if (closing || res.destroyed) return res.end();
      return route === '/events' ? addClient(res) : json(res, 200, snapshot);
    }

    const body = await readBody(req);
    if (!accepting) return json(res, 503, { ok: false });
    if (route === '/shutdown') {
      if (!body || (body.instanceId !== undefined && body.instanceId !== instanceId)) return json(res, 409, { ok: false });
      res.once('finish', () => setImmediate(close));
      return json(res, 200, { ok: true });
    }
    if (!validCid(body?.conversationId)) return json(res, 400, { ok: false });
    if (route === '/dismiss') {
      if (!priorities.has(body.expectedState) || !time(body.expectedUpdatedAtMs, 0)) return json(res, 400, { ok: false });
      const matched = await dismiss(body);
      return json(res, 200, { ok: true, dismissed: matched });
    }
    if (route === '/state') {
      if (body.isSubagent !== true && body.state !== 'idle' && !priorities.has(body.state)) return json(res, 400, { ok: false });
      saveState(body);
    } else if (body.isSubagent !== true) {
      const cid = body.conversationId;
      const task = tasks.entries.get(cid);
      const updatedAtMs = time(body.updatedAtMs, Date.now());
      if (task?.state !== 'idle' && updatedAtMs >= (advisors.entries.get(cid)?.updatedAtMs ?? 0)) {
        advisors.entries.set(cid, { ...compactAdvisor(body), updatedAtMs });
        pruneState(Date.now(), advisors);
      }
    }
    schedule();
    return json(res, 200, { ok: true });
  }

  const server = http.createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { ok: false });
      else res.destroy();
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  function close() {
    if (closing) return closing;
    accepting = false;
    closing = new Promise((resolve) => {
      server.close(() => {
        if (readJson(pidFile(supportDir))?.instanceId === instanceId) fs.rmSync(pidFile(supportDir), { force: true });
        resolve();
      });
    });
    for (const res of clients.keys()) {
      dropClient(res);
      res.destroy();
    }
    for (const socket of sockets) socket.destroy();
    return closing;
  }

  if (daemon && liveHubPort(supportDir) !== port) return null;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  port = server.address().port;
  try {
    // A hook already in flight when "off" saved its config cannot publish a PID.
    if (daemon && liveHubPort(supportDir) !== port) {
      await close();
      return null;
    }
    pruneState(Date.now());
    writePrivateJson(pidFile(supportDir), { pid: process.pid, port, instanceId, startedAt });
    if (daemon && liveHubPort(supportDir) !== port) {
      await close();
      return null;
    }
    accepting = true;
  } catch (err) {
    await close();
    throw err;
  }
  return { port, instanceId, close, get clientCount() { return clients.size; }, get reconciling() { return Boolean(reconcileTimer); } };
}

async function main() {
  const supportDir = getSupportDir();
  const initial = process.env.ANTIPET_HUB_BOOTSTRAP_STATE;
  delete process.env.ANTIPET_HUB_BOOTSTRAP_STATE;
  const port = liveHubPort(supportDir);
  if (!port) return;
  let hub;
  try { hub = await startHub({ supportDir, daemon: true }); }
  catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
  }
  if (hub) {
    process.once('SIGINT', hub.close);
    process.once('SIGTERM', hub.close);
  }
  if (initial) {
    const update = JSON.parse(initial);
    // Another hook can win the bind while this process is still starting.
    for (let i = 0; i < 5 && liveHubPort(supportDir) === port; i++) {
      if ((hub || (await getHubStatus({ supportDir, port })).running)
          && await postHubState(supportDir, port, update)) break;
      await pause(40);
    }
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === script) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
