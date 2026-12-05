#!/usr/bin/env node
/**
 * Desk Pet strictly read-only hook bridge for Antigravity.
 * - Never blocks, denies, auto-approves, or forces confirmation prompts.
 * - Resolves real conversation titles via local ConversationService when available.
 * - Pushes compact status updates to DeskPet.app on 127.0.0.1:47921.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSupportDir, liveHubPort, postHubState } from './ghost-hub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_BUNDLE = path.join(PLUGIN_ROOT, 'app', 'DeskPet.app');
const APP_BINARY = path.join(APP_BUNDLE, 'Contents', 'MacOS', 'DeskPet');
const SUPPORT_DIR = getSupportDir();
const AGY_ANNOTATIONS_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'annotations');
const CONFIG_PATH = path.join(SUPPORT_DIR, 'config.json');
const TOKEN_PATH = path.join(SUPPORT_DIR, 'bridge-token');
const CACHE_PATH = path.join(SUPPORT_DIR, 'conv-cache.json');
const DEFAULT_PORT = 47921;

const CLI_EVENT = process.argv[2] || '';

function emitHookOutput(eventName) {
  if (eventName === 'PreToolUse') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  } else if (eventName === 'Stop') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  } else {
    process.stdout.write('{}');
  }
}

function readStdin(timeoutMs = 200) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch {}
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {}
}

function readToken() {
  try {
    if (!fs.existsSync(TOKEN_PATH)) return '';
    return fs.readFileSync(TOKEN_PATH, 'utf8').trim();
  } catch {
    return '';
  }
}

function getPort() {
  const cfg = readJsonSafe(CONFIG_PATH, {});
  const p = Number(cfg?.port);
  return Number.isInteger(p) && p > 1024 && p < 65535 ? p : DEFAULT_PORT;
}

function isAutoStartEnabled() {
  const frontends = readJsonSafe(path.join(SUPPORT_DIR, 'frontends.json'), {});
  if (typeof frontends?.desktopAutoStart === 'boolean') return frontends.desktopAutoStart;
  const cfg = readJsonSafe(CONFIG_PATH, {});
  return cfg?.autoStart !== false;
}

function httpGet(port, urlPath, timeoutMs = 200) {
  return new Promise((resolve) => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path: urlPath, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function httpPost(port, urlPath, payload, token, timeoutMs = 300) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body)
    };
    if (token) headers['X-DeskPet-Token'] = token;

    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method: 'POST', headers, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 300);
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.write(body);
    req.end();
  });
}

function launchPetApp() {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin' || !fs.existsSync(APP_BINARY)) {
      resolve(false);
      return;
    }
    execFile('open', ['-g', '-a', APP_BUNDLE], { timeout: 1500 }, (err) => {
      resolve(!err);
    });
  });
}

function fetchConversationMetaFromLS(conversationId, timeoutMs = 250) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf || !conversationId) return Promise.resolve(null);

  const lastColon = addr.lastIndexOf(':');
  if (lastColon <= 0) return Promise.resolve(null);
  const hostname = addr.slice(0, lastColon);
  const port = Number(addr.slice(lastColon + 1));
  if (!Number.isInteger(port)) return Promise.resolve(null);

  return new Promise((resolve) => {
    const body = JSON.stringify({ conversationId });
    const req = http.request(
      {
        hostname,
        port,
        path: '/product.v1.ConversationService/GetConversation',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
          'Content-Length': Buffer.byteLength(body)
        },
        timeout: timeoutMs
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          if (res.statusCode !== 200) { resolve(null); return; }
          try {
            const data = JSON.parse(raw);
            const title = String(data?.annotations?.title || '').trim();
            const summary = String(data?.state?.summary || '').trim();
            const parentId = String(data?.metadata?.parentConversationId || '').trim();
            const rootId = String(data?.metadata?.rootConversationId || '').trim();
            const isSubagent = Boolean(parentId) || (Boolean(rootId) && rootId !== conversationId);
            resolve({ title, summary, parentId, isSubagent });
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.write(body);
    req.end();
  });
}

function truncateText(text, maxLen = 28) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function expandTilde(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return '';
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function inspectTranscriptOrigin(payload, conversationId) {
  const candidates = [];
  if (payload?.transcriptPath) candidates.push(expandTilde(payload.transcriptPath));
  if (conversationId) {
    candidates.push(path.join(os.homedir(), '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
  }

  for (const filePath of candidates) {
    try {
      if (!filePath || !fs.existsSync(filePath)) continue;
      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      if (bytesRead <= 0) continue;

      const text = buf.subarray(0, bytesRead).toString('utf8');
      const nl = text.indexOf('\n');
      const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
      if (!firstLine) continue;

      let obj = null;
      try {
        obj = JSON.parse(firstLine);
      } catch {
        // Line 0 may exceed 4096 bytes for huge prompts; check leading JSON fields safely.
        const isSystem = /"source"\s*:\s*"SYSTEM"/.test(firstLine) || /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(firstLine);
        const isUser = /"source"\s*:\s*"USER_EXPLICIT"/.test(firstLine) || /"type"\s*:\s*"USER_INPUT"/.test(firstLine);
        const senderMatch = firstLine.match(/sender=([0-9a-f-]{36})/i);
        if (isSystem) return { isSubagent: true, parentId: senderMatch ? senderMatch[1] : '', firstUserPrompt: '' };
        if (isUser) return { isSubagent: false, parentId: '', firstUserPrompt: '' };
        continue;
      }

      const source = String(obj?.source || '');
      const type = String(obj?.type || '');
      const content = String(obj?.content || '');
      const senderMatch = content.match(/sender=([0-9a-f-]{36})/i);

      if (source === 'SYSTEM' || type === 'SYSTEM_MESSAGE') {
        return { isSubagent: true, parentId: senderMatch ? senderMatch[1] : '', firstUserPrompt: '' };
      }
      if (source === 'USER_EXPLICIT' || type === 'USER_INPUT') {
        const inner = content.replace(/^[\s\S]*?<USER_REQUEST>\s*/i, '').replace(/\s*<\/USER_REQUEST>[\s\S]*$/i, '');
        return { isSubagent: false, parentId: '', firstUserPrompt: truncateText(inner, 56) };
      }
    } catch {}
  }
  return null;
}

function extractProjectName(payload) {
  const paths = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  if (paths.length === 0) return '';
  const first = String(paths[0] || '').replace(/\/+$/, '');
  if (!first) return '';
  return path.basename(first);
}

function describeTool(toolName, args) {
  const low = String(toolName || '').toLowerCase();
  const base = low.split(':').pop().split('.').pop();

  if (base === 'ask_question') {
    const qs = Array.isArray(args?.questions) ? args.questions : [];
    const qText = truncateText(qs[0]?.question || '', 26);
    return { state: 'needs_input', detail: qText ? `等待选择 · ${qText}` : '等待你做选择' };
  }
  if (base === 'ask_permission') {
    const target = truncateText(args?.Target || args?.Action || '', 22);
    return { state: 'needs_input', detail: target ? `等待权限 · ${target}` : '等待权限确认' };
  }
  if ((base === 'write_file' || base === 'edit_file') && args?.ArtifactMetadata?.RequestFeedback === true) {
    const file = path.basename(String(args?.Path || ''));
    return {
      state: 'needs_input',
      pendingReview: true,
      detail: file ? `等待审阅 · ${truncateText(file, 20)}` : '计划/文档待审阅'
    };
  }
  if (base === 'read_file' || base === 'list_dir' || base === 'find_by_name' || base === 'grep_search') {
    const p = args?.Path || args?.SearchPath || args?.SearchDirectory || '';
    const f = p ? path.basename(String(p)) : '';
    return { state: 'running', detail: f ? `查看 ${truncateText(f, 16)}` : '检索代码中' };
  }
  if (base === 'write_file' || base === 'edit_file' || base === 'multi_replace_file_content') {
    const p = args?.Path || args?.TargetFile || '';
    const f = p ? path.basename(String(p)) : '';
    return { state: 'running', detail: f ? `编辑 ${truncateText(f, 16)}` : '编辑文件中' };
  }
  if (base === 'run_command') {
    const summary = truncateText(args?.toolSummary || args?.CommandLine || '', 18);
    return { state: 'running', detail: summary ? `执行 · ${summary}` : '执行终端命令' };
  }
  if (base === 'search_web' || base === 'read_url_content') {
    return { state: 'running', detail: '检索网络资料' };
  }
  if (base === 'invoke_subagent' || base === 'run_workflow' || base === 'swarm') {
    const role = truncateText(args?.Role || args?.Description || args?.name || '', 16);
    return { state: 'running', detail: role ? `调度 · ${role}` : '调度子代理' };
  }
  if (base === 'generate_image') {
    return { state: 'running', detail: '生成图片中' };
  }
  if (base === 'call_mcp_tool') {
    const name = truncateText(args?.ToolName || args?.ServerName || '', 16);
    return { state: 'running', detail: name ? `工具 · ${name}` : '调用外部工具' };
  }
  return { state: 'running', detail: '处理任务中' };
}

function pruneCache(cache) {
  const now = Date.now();
  const entries = Object.entries(cache || {});
  if (entries.length <= 80) return cache || {};
  entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  const kept = {};
  for (const [k, v] of entries.slice(0, 60)) {
    if (now - (v?.updatedAt || 0) < 24 * 3600 * 1000) kept[k] = v;
  }
  return kept;
}

function unescapePbtxtString(s) {
  return String(s || '').replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
}

function parsePbtxtTitle(txt) {
  const m = txt.match(/(?:^|\s)title:"((?:[^"\\]|\\.)*)"/);
  return m ? unescapePbtxtString(m[1]) : '';
}

function extractBtwFromPbtxt(txt, parentId, conversationId) {
  const needle = `side_question_cascade_ids:"${conversationId}"`;
  if (!txt.includes(needle)) return null;
  const parentTitle = parsePbtxtTitle(txt);
  let btwTitle = '';
  const re = /side_question_titles:\{key:"([^"]+)"\s+value:"((?:[^"\\]|\\.)*)"\}/g;
  let m;
  while ((m = re.exec(txt)) !== null) {
    if (m[1] === conversationId) {
      btwTitle = unescapePbtxtString(m[2]);
      break;
    }
  }
  return {
    found: true,
    isBtw: true,
    parentId,
    parentTitle,
    title: btwTitle,
    isRealTitle: Boolean(btwTitle)
  };
}

function inspectLocalAnnotations(conversationId, cachedEntry = null) {
  if (!conversationId) return null;
  try {
    // 1) Own annotation file => authoritative Main conversation (also catches BTW -> Main promotions).
    const ownPath = path.join(AGY_ANNOTATIONS_DIR, `${conversationId}.pbtxt`);
    if (fs.existsSync(ownPath)) {
      const txt = fs.readFileSync(ownPath, 'utf8');
      const title = parsePbtxtTitle(txt);
      return {
        found: true,
        isBtw: false,
        parentId: '',
        parentTitle: '',
        title,
        isRealTitle: Boolean(title)
      };
    }

    // 2) Fast path: known subagent has no own annotation and cannot be a BTW thread — skip 48-file scan.
    if (cachedEntry?.isSubagent === true && cachedEntry?.originChecked === true) {
      return null;
    }

    // 3) Fast path: known BTW thread — check cached parent annotation file directly first (1 read vs 48).
    if (cachedEntry?.isBtw && cachedEntry?.parentId) {
      const parentPath = path.join(AGY_ANNOTATIONS_DIR, `${cachedEntry.parentId}.pbtxt`);
      if (fs.existsSync(parentPath)) {
        try {
          const pTxt = fs.readFileSync(parentPath, 'utf8');
          const hit = extractBtwFromPbtxt(pTxt, cachedEntry.parentId, conversationId);
          if (hit) return hit;
        } catch {}
      }
    }

    // 4) Fallback scan parent annotations for side_question_cascade_ids => authoritative BTW side-thread.
    if (!fs.existsSync(AGY_ANNOTATIONS_DIR)) return null;
    const files = fs.readdirSync(AGY_ANNOTATIONS_DIR);
    for (const f of files) {
      if (!f.endsWith('.pbtxt')) continue;
      const full = path.join(AGY_ANNOTATIONS_DIR, f);
      let txt = '';
      try { txt = fs.readFileSync(full, 'utf8'); } catch { continue; }
      const hit = extractBtwFromPbtxt(txt, f.slice(0, -6), conversationId);
      if (hit) return hit;
    }
  } catch {}
  return null;
}

async function resolveConversationContext(conversationId, payload, cache) {
  const now = Date.now();
  const entry = cache[conversationId] || {};
  const needRefresh = !entry.lsFetchedAt || (now - entry.lsFetchedAt > 45000) || !entry.title;

  let lsMeta = null;
  if (needRefresh) {
    lsMeta = await fetchConversationMetaFromLS(conversationId);
  }

  const localAnn = inspectLocalAnnotations(conversationId, entry);

  let origin = null;
  if (entry.originChecked !== true || entry.isSubagent == null) {
    origin = inspectTranscriptOrigin(payload, conversationId);
  }

  const project = extractProjectName(payload) || entry.project || '';
  const fallbackInput = truncateText(payload?.lastUserInput || '', 56);
  const lsRealTitle = (lsMeta?.title || '').trim();
  const annRealTitle = (localAnn?.title || '').trim();

  // Always prefer fresh real title from local annotations or LS so renames propagate immediately.
  const freshRealTitle = annRealTitle || lsRealTitle;
  const hasRealTitle = Boolean(freshRealTitle) || (Boolean(entry.isRealTitle) && Boolean(entry.title));
  const title = freshRealTitle
    || (entry.isRealTitle ? entry.title : '')
    || entry.title
    || truncateText(lsMeta?.summary || '', 56)
    || fallbackInput
    || (origin?.firstUserPrompt || '')
    || '';

  let isSubagent = Boolean(entry.isSubagent);
  if (localAnn?.found) {
    isSubagent = false;
  } else if (lsMeta) {
    isSubagent = lsMeta.isSubagent;
  } else if (origin) {
    isSubagent = origin.isSubagent;
  }

  let isBtw = Boolean(entry.isBtw);
  let parentId = entry.parentId || '';
  let parentTitle = entry.parentTitle || '';
  if (localAnn?.found) {
    isBtw = Boolean(localAnn.isBtw);
    parentId = localAnn.parentId || '';
    parentTitle = localAnn.parentTitle || '';
  } else if (isSubagent) {
    isBtw = false;
    parentId = (lsMeta?.parentId) || (origin?.parentId) || parentId;
    parentTitle = '';
  }

  const originKnown = Boolean(localAnn?.found || lsMeta || origin || entry.originChecked);

  cache[conversationId] = {
    ...entry,
    title,
    isRealTitle: hasRealTitle,
    project,
    isSubagent,
    isBtw,
    parentId,
    parentTitle,
    originChecked: originKnown,
    lsFetchedAt: lsMeta ? now : (entry.lsFetchedAt || 0),
    updatedAt: now
  };
  return cache[conversationId];
}

function cacheEntryChanged(prev, next, now) {
  if (!prev) return true;
  const keys = [
    'title', 'isRealTitle', 'project', 'isSubagent', 'isBtw',
    'parentId', 'parentTitle', 'originChecked', 'pendingReview', 'pendingReviewDetail'
  ];
  for (const k of keys) {
    if (prev[k] !== next[k]) return true;
  }
  return (now - (prev.updatedAt || 0)) > 60000;
}

async function postStateWithAutoStart(port, payload, token, eventName) {
  const ok = await httpPost(port, '/state', payload, token, 260);
  if (ok) return true;
  if (eventName === 'SessionStart' || eventName === 'PreInvocation' || eventName === 'Stop') {
    if (isAutoStartEnabled()) {
      const launched = await launchPetApp();
      if (launched) {
        await new Promise((r) => setTimeout(r, 420));
        return await httpPost(port, '/state', payload, token, 280);
      }
    }
  }
  return false;
}

async function feedGhostHub(update, eventName) {
  const port = liveHubPort(SUPPORT_DIR);
  if (!port) return;
  const canStart = ['SessionStart', 'PreInvocation', 'Stop'].includes(eventName);
  const payload = update && { ...update, updatedAtMs: update.updatedAtMs ?? Date.now() };
  if (payload || canStart) await postHubState(SUPPORT_DIR, port, payload, { startIfUnoccupied: canStart });
}

async function main() {
  const receivedAt = Date.now();
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw && raw.trim()) payload = JSON.parse(raw);
  } catch {
    payload = {};
  }

  const eventName = CLI_EVENT || payload.hookEventName || '';
  const conversationId = String(payload.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  if (!conversationId) {
    await feedGhostHub(null, eventName);
    emitHookOutput(eventName);
    return;
  }

  const port = getPort();
  const rawCache = readJsonSafe(CACHE_PATH, {});
  const prevEntry = rawCache[conversationId] ? { ...rawCache[conversationId] } : null;
  const cache = pruneCache(rawCache);
  const ctx = await resolveConversationContext(conversationId, payload, cache);
  const token = readToken();

  // Filter out internal subagent / Teamwork child conversations completely so only user-opened conversations appear.
  if (ctx.isSubagent) {
    if (cacheEntryChanged(prevEntry, cache[conversationId], Date.now())) {
      writeJsonSafe(CACHE_PATH, cache);
    }
    const removal = {
      conversationId,
      project: ctx.project,
      title: ctx.title,
      isSubagent: true,
      parentId: ctx.parentId,
      state: 'idle',
      detail: '',
      event: eventName
    };
    await Promise.all([
      httpPost(port, '/state', removal, token, 220),
      feedGhostHub({ ...removal, updatedAtMs: receivedAt }, eventName)
    ]);
    emitHookOutput(eventName);
    return;
  }

  // Defer SessionStart when transcript origin is not yet written and no user input is present (prevents transient subagent flicker).
  if (eventName === 'SessionStart' && !ctx.originChecked && !String(payload.lastUserInput || '').trim()) {
    if (cacheEntryChanged(prevEntry, cache[conversationId], Date.now())) {
      writeJsonSafe(CACHE_PATH, cache);
    }
    await feedGhostHub(null, eventName);
    emitHookOutput(eventName);
    return;
  }

  let update = null;

  if (eventName === 'SessionStart') {
    cache[conversationId].pendingReview = false;
    update = {
      conversationId,
      project: ctx.project,
      title: ctx.title,
      isSubagent: ctx.isSubagent,
      parentId: ctx.parentId,
      state: ctx.isSubagent ? 'background' : 'running',
      detail: ctx.isSubagent ? '子代理已启动' : '新对话已开始',
      event: eventName
    };
  } else if (eventName === 'PreInvocation') {
    cache[conversationId].pendingReview = false;
    update = {
      conversationId,
      project: ctx.project,
      title: ctx.title,
      isSubagent: ctx.isSubagent,
      parentId: ctx.parentId,
      state: ctx.isSubagent ? 'background' : 'running',
      detail: ctx.isSubagent ? '子代理思考中' : '思考规划中',
      event: eventName
    };
  } else if (eventName === 'PreToolUse') {
    const toolCall = payload.toolCall || { name: payload.toolName || '', args: payload.toolArgs || {} };
    const toolName = String(toolCall.name || '');
    const args = (toolCall.args && typeof toolCall.args === 'object') ? toolCall.args : {};
    const info = describeTool(toolName, args);

    if (info.pendingReview) {
      cache[conversationId].pendingReview = true;
      cache[conversationId].pendingReviewDetail = info.detail;
    }

    const effectiveState = ctx.isSubagent && info.state === 'running' ? 'background' : info.state;
    update = {
      conversationId,
      project: ctx.project,
      title: ctx.title,
      isSubagent: ctx.isSubagent,
      parentId: ctx.parentId,
      state: effectiveState,
      detail: info.detail,
      event: eventName
    };
  } else if (eventName === 'PostToolUse') {
    const toolCall = payload.toolCall || { name: payload.toolName || '', args: payload.toolArgs || {} };
    const low = String(toolCall.name || '').toLowerCase().split(':').pop().split('.').pop();
    const hasError = Boolean(payload.error);

    if (hasError && !ctx.isSubagent) {
      const errSnippet = truncateText(typeof payload.error === 'string' ? payload.error : '工具执行出错', 26);
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: false,
        parentId: ctx.parentId,
        state: 'error',
        detail: `工具报错 · ${errSnippet}`,
        event: eventName
      };
    } else if (low === 'ask_question' || low === 'ask_permission') {
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: ctx.isSubagent,
        parentId: ctx.parentId,
        state: ctx.isSubagent ? 'background' : 'running',
        detail: '已收到确认，继续处理',
        event: eventName
      };
    } else if (!cache[conversationId].pendingReview) {
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: ctx.isSubagent,
        parentId: ctx.parentId,
        state: ctx.isSubagent ? 'background' : 'running',
        detail: '继续处理中',
        event: eventName
      };
    }
  } else if (eventName === 'PostInvocation') {
    if (!cache[conversationId].pendingReview) {
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: ctx.isSubagent,
        parentId: ctx.parentId,
        state: ctx.isSubagent ? 'background' : 'running',
        detail: '整理结果中',
        event: eventName
      };
    }
  } else if (eventName === 'Stop') {
    const reason = String(payload.terminationReason || '').toLowerCase();
    const hasError = Boolean(payload.error) || reason.includes('error') || reason.includes('max_steps');
    const isCanceled = reason.includes('cancel');
    const fullyIdle = payload.fullyIdle !== false;

    if (ctx.isSubagent) {
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: true,
        parentId: ctx.parentId,
        state: 'idle',
        detail: '子代理已结束',
        event: eventName
      };
    } else if (hasError) {
      const detail = reason.includes('max_steps')
        ? '达到步数上限，需人工介入'
        : `任务报错 · ${truncateText(payload.error || '执行中断', 22)}`;
      cache[conversationId].pendingReview = false;
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: false,
        parentId: ctx.parentId,
        state: 'error',
        detail,
        event: eventName
      };
    } else if (isCanceled) {
      cache[conversationId].pendingReview = false;
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: false,
        parentId: ctx.parentId,
        state: 'idle',
        detail: '已取消',
        event: eventName
      };
    } else if (!fullyIdle) {
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: false,
        parentId: ctx.parentId,
        state: 'background',
        detail: '后台任务仍在运行',
        event: eventName
      };
    } else if (cache[conversationId].pendingReview) {
      const detail = cache[conversationId].pendingReviewDetail || '计划/文档待审阅';
      cache[conversationId].pendingReview = false;
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: false,
        parentId: ctx.parentId,
        state: 'needs_input',
        detail,
        event: eventName
      };
    } else {
      update = {
        conversationId,
        project: ctx.project,
        title: ctx.title,
        isSubagent: false,
        parentId: ctx.parentId,
        state: 'ready',
        detail: '已完成，等你继续指示',
        event: eventName
      };
    }
  }

  if (cacheEntryChanged(prevEntry, cache[conversationId], Date.now())) {
    writeJsonSafe(CACHE_PATH, cache);
  }

  if (update) {
    update.titleIsReal = Boolean(ctx.isRealTitle);
    update.isBtw = Boolean(ctx.isBtw);
    update.parentId = ctx.parentId || '';
    update.parentTitle = ctx.parentTitle || '';
    await Promise.all([
      postStateWithAutoStart(port, update, token, eventName),
      feedGhostHub({ ...update, updatedAtMs: receivedAt }, eventName)
    ]);
  }

  emitHookOutput(eventName);
}

main()
  .then(() => process.exit(0))
  .catch(() => {
    emitHookOutput(CLI_EVENT);
    process.exit(0);
  });
