#!/usr/bin/env node
/**
 * Local control utility for Desk Pet (used by hatch-pet-skin skill & diagnostics).
 * Commands:
 *   node ./scripts/pet-ctl.mjs status
 *   node ./scripts/pet-ctl.mjs skins
 *   node ./scripts/pet-ctl.mjs import <source-image-or-dir> [skin-name]
 *   node ./scripts/pet-ctl.mjs set-skin <skin-id>
 *   node ./scripts/pet-ctl.mjs set-scale <0.50-2.20>
 *   node ./scripts/pet-ctl.mjs reset-position (alias: reset-pos)
 *   node ./scripts/pet-ctl.mjs sync
 *   node ./scripts/pet-ctl.mjs reload
 *   node ./scripts/pet-ctl.mjs launch
 *   node ./scripts/pet-ctl.mjs ghosts <status|on|off|config|hub> [options]
 *   node ./scripts/pet-ctl.mjs frontends <status|desktop-auto-start> [on|off]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { composerGhostsCli } from './composer-ghosts.mjs';
import { getHubStatus, getSupportDir, readJson, writePrivateJson } from './ghost-hub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_BUNDLE = path.join(PLUGIN_ROOT, 'app', 'DeskPet.app');
const SUPPORT_DIR = getSupportDir();
const SKINS_DIR = path.join(SUPPORT_DIR, 'skins');
const CONFIG_PATH = path.join(SUPPORT_DIR, 'config.json');
const TOKEN_PATH = path.join(SUPPORT_DIR, 'bridge-token');
const DEFAULT_PORT = 47921;
const IMAGE_EXTS = new Set(['.png', '.gif', '.webp', '.jpg', '.jpeg']);

function getPort() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (Number.isInteger(cfg?.port)) return cfg.port;
  } catch {}
  return DEFAULT_PORT;
}

function getToken() {
  try {
    return fs.readFileSync(TOKEN_PATH, 'utf8').trim();
  } catch {
    return '';
  }
}

function apiRequest(method, urlPath, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const port = getPort();
    const token = getToken();
    const body = bodyObj ? JSON.stringify(bodyObj) : '';
    const headers = {};
    if (token) headers['X-DeskPet-Token'] = token;
    if (body) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, headers, timeout: 1500 },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          try { resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : {} }); }
          catch { resolve({ status: res.statusCode, data: raw }); }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); reject(new Error('DeskPet app not responding')); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function sanitizeName(raw) {
  return String(raw || '')
    .trim()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/g, '-')
    .replace(/^-+|-+$/g, '') || `custom-${Date.now()}`;
}

function listLocalSkins() {
  fs.mkdirSync(SKINS_DIR, { recursive: true });
  const builtIn = [
    { id: 'builtin:pixel-bot', type: 'builtin', name: '赛博小机器人' },
    { id: 'builtin:pixel-ghost', type: 'builtin', name: '像素幽灵' }
  ];
  const custom = [];
  for (const entry of fs.readdirSync(SKINS_DIR, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(SKINS_DIR, entry.name);
    if (entry.isDirectory()) {
      const files = fs.readdirSync(full).filter((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()));
      if (files.some((f) => f.toLowerCase().startsWith('idle.'))) {
        custom.push({ id: `custom:${entry.name}`, type: 'pack', name: entry.name, path: full, states: files });
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (IMAGE_EXTS.has(ext)) {
        const stem = entry.name.slice(0, -ext.length);
        custom.push({ id: `custom:${stem}`, type: ext === '.gif' ? 'gif' : 'image', name: stem, path: full });
      }
    }
  }
  return { defaultSkin: 'builtin:pixel-ghost', skinsDir: SKINS_DIR, builtIn, custom };
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'ghosts') {
    process.exitCode = await composerGhostsCli(args);
    return;
  }

  if (cmd === 'frontends') {
    const file = path.join(SUPPORT_DIR, 'frontends.json');
    const saved = readJson(file);
    const overrides = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    const ghosts = readJson(path.join(SUPPORT_DIR, 'composer-ghosts.json'));
    if (args.length === 2 && args[0] === 'desktop-auto-start' && ['on', 'off'].includes(args[1])) {
      overrides.desktopAutoStart = args[1] === 'on';
      fs.mkdirSync(SUPPORT_DIR, { recursive: true });
      writePrivateJson(file, overrides);
    } else if (args.length !== 1 || args[0] !== 'status') {
      throw new Error('Usage: pet-ctl.mjs frontends status | desktop-auto-start <on|off>');
    }
    const desktopAutoStart = typeof overrides.desktopAutoStart === 'boolean'
      ? overrides.desktopAutoStart : readJson(CONFIG_PATH)?.autoStart !== false;
    const enabled = ghosts?.enabled === true;
    const mode = ghosts?.mode ?? 'ambient';
    const hub = mode === 'live' || fs.existsSync(path.join(SUPPORT_DIR, 'ghost-hub.pid'))
      ? await getHubStatus({ supportDir: SUPPORT_DIR }) : { running: false };
    console.log(JSON.stringify({ ok: true, desktopAutoStart, composerGhosts: { enabled, mode }, hub }, null, 2));
    return;
  }

  const [arg1, arg2] = args;
  fs.mkdirSync(SKINS_DIR, { recursive: true });

  if (cmd === 'skins') {
    console.log(JSON.stringify(listLocalSkins(), null, 2));
    return;
  }

  if (cmd === 'launch') {
    execFileSync('open', ['-g', '-a', APP_BUNDLE]);
    console.log(JSON.stringify({ ok: true, launched: APP_BUNDLE }));
    return;
  }

  if (cmd === 'status') {
    const res = await apiRequest('GET', '/status');
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === 'reload') {
    const res = await apiRequest('POST', '/reload-skins', {});
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === 'set-skin') {
    if (!arg1) throw new Error('Usage: pet-ctl.mjs set-skin <skin-id>');
    const res = await apiRequest('POST', '/set-skin', { skin: arg1 });
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === 'set-scale') {
    const val = Number(arg1);
    if (!Number.isFinite(val)) throw new Error('Usage: pet-ctl.mjs set-scale <0.50-2.20>');
    const res = await apiRequest('POST', '/set-scale', { scale: val });
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === 'reset-position' || cmd === 'reset-pos') {
    const res = await apiRequest('POST', '/reset-position', {});
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status < 200 || res.status >= 300 || res.data?.ok === false) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'reconcile') {
    const res = await apiRequest('POST', '/reconcile', {});
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === 'sync') {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!addr || !csrf) {
      const res = await apiRequest('POST', '/reconcile', {});
      console.log(JSON.stringify({ ok: true, mode: 'local-reconcile', ...res.data }, null, 2));
      return;
    }
    const lastColon = addr.lastIndexOf(':');
    const lsHost = addr.slice(0, lastColon);
    const lsPort = Number(addr.slice(lastColon + 1));

    const lsData = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ pageSize: 30, includeArchived: false });
      const req = http.request(
        {
          hostname: lsHost,
          port: lsPort,
          path: '/product.v1.ConversationService/ListConversations',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
            'Content-Length': Buffer.byteLength(body)
          },
          timeout: 2000
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            try { resolve(JSON.parse(raw)); }
            catch (e) { reject(e); }
          });
        }
      );
      req.on('timeout', () => { req.destroy(); reject(new Error('ConversationService timeout')); });
      req.on('error', reject);
      req.write(body);
      req.end();
    });

    const cachePath = path.join(SUPPORT_DIR, 'conv-cache.json');
    let convCache = {};
    try { convCache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch {}

    const synced = [];
    const now = Date.now();
    for (const c of lsData?.conversations || []) {
      const cid = c?.id;
      const runState = c?.state?.runState;
      const parentId = c?.metadata?.parentConversationId || '';
      const rootId = c?.metadata?.rootConversationId || '';
      if (!cid) continue;
      if (parentId || (rootId && rootId !== cid)) continue;

      const realTitle = String(c?.annotations?.title || '').replace(/\s+/g, ' ').trim().slice(0, 64);
      const summaryTitle = String(c?.state?.summary || '').replace(/\s+/g, ' ').trim().slice(0, 64);
      if (realTitle) {
        convCache[cid] = {
          ...(convCache[cid] || {}),
          title: realTitle,
          isRealTitle: true,
          isSubagent: false,
          originChecked: true,
          updatedAt: now
        };
      }

      if (runState !== 'RUN_STATE_RUNNING') continue;

      const updMs = Date.parse(c?.state?.updateTime || '') || now;
      const ageSec = (now - updMs) / 1000;
      const title = realTitle || summaryTitle;
      const project = String(convCache?.[cid]?.project || '');
      const state = ageSec > 300 ? 'background' : 'running';
      const detail = ageSec > 300 ? '长时间运行中' : '运行中';

      await apiRequest('POST', '/state', {
        conversationId: cid,
        project,
        title,
        titleIsReal: Boolean(realTitle),
        state,
        detail,
        isSubagent: false,
        updatedAtMs: updMs,
        silent: true
      });
      synced.push({ conversationId: cid, title, state });
    }
    try { fs.writeFileSync(cachePath, JSON.stringify(convCache), { mode: 0o600 }); } catch {}
    console.log(JSON.stringify({ ok: true, syncedCount: synced.length, synced }, null, 2));
    return;
  }

  if (cmd === 'import') {
    if (!arg1) throw new Error('Usage: pet-ctl.mjs import <image-or-pack-dir> [skin-name]');
    const src = path.resolve(arg1);
    if (!fs.existsSync(src)) throw new Error(`Source not found: ${src}`);
    const stat = fs.statSync(src);
    const name = sanitizeName(arg2 || path.basename(src));
    let skinId = `custom:${name}`;
    let dest = '';

    if (stat.isDirectory()) {
      dest = path.join(SKINS_DIR, name);
      fs.cpSync(src, dest, { recursive: true, force: true });
    } else {
      const ext = path.extname(src).toLowerCase();
      if (!IMAGE_EXTS.has(ext)) throw new Error(`Unsupported image extension: ${ext}`);
      dest = path.join(SKINS_DIR, `${name}${ext}`);
      fs.copyFileSync(src, dest);
    }

    let switched = false;
    try {
      await apiRequest('POST', '/reload-skins', {});
      const res = await apiRequest('POST', '/set-skin', { skin: skinId });
      switched = res.status === 200;
    } catch {}

    console.log(JSON.stringify({ ok: true, skinId, dest, switched }, null, 2));
    return;
  }

  console.error('Commands: status | skins | import <path> [name] | set-skin <id> | set-scale <scale> | reset-position (reset-pos) | sync | reload | launch | ghosts <status|on|off|config|hub> | frontends <status|desktop-auto-start>');
  process.exit(1);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
