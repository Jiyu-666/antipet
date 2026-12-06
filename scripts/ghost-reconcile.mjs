import fs from 'node:fs';
import path from 'node:path';

export const validCid = (id) => typeof id === 'string' && /^[0-9a-f-]{8,64}$/i.test(id);
const hour = 3_600_000;
const suspendedWindowMs = 12 * hour;
const maxBackgroundGhosts = 6;

function parseDbTimeMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return n > 1e12 ? n : n * 1000;
  }
  const parsed = Date.parse(trimmed.replace(' ', 'T'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function stat(file) {
  try {
    const entry = fs.lstatSync(file);
    return entry.isFile() ? entry : null;
  } catch {
    return null;
  }
}

function stamp(entry) {
  return entry ? `${entry.mtimeMs}:${entry.size}` : '';
}

function hasRequiredSidecars(file, wal) {
  if (wal && stat(file + '-shm')) return true;
  // The SQLite header uses 2 for WAL mode. Avoid creating WAL/SHM sidecars.
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(20);
    return fs.readSync(fd, header) === header.length && header[18] === 1 && header[19] === 1;
  } finally {
    fs.closeSync(fd);
  }
}

function unescapeText(text = '') {
  return text.replace(/\\(["\\])/g, '$1').trim();
}

function annotations(root, cache) {
  const records = new Map();
  const seen = new Set();
  try {
    const dir = fs.opendirSync(path.join(root, 'annotations'));
    try {
      // Bound directory traversal, per-file reads, and cache size.
      for (let i = 0; i < 512; i++) {
        const entry = dir.readSync();
        if (!entry) break;
        const cid = entry.name.slice(0, -6);
        if (!entry.isFile() || !entry.name.endsWith('.pbtxt') || !validCid(cid)) continue;
        const file = path.join(dir.path, entry.name);
        const info = stat(file);
        if (!info || info.size > 64 * 1024) continue;
        try {
          let cached = cache.get(cid);
          if (cached?.stamp !== stamp(info)) {
            const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            let text;
            try {
              const bytes = Buffer.alloc(info.size);
              text = bytes.toString('utf8', 0, fs.readSync(fd, bytes));
            } finally {
              fs.closeSync(fd);
            }
            const title = unescapeText(text.match(/(?:^|\s)title:\s*"((?:[^"\\]|\\.)*)"/)?.[1]);
            const archived = /(?:^|\s)archived:\s*true(?:\s|\}|$)/.test(text);
            const viewedAtMs = Number(text.match(/last_user_view_time:\s*\{\s*seconds:\s*(\d+)/)?.[1] ?? 0) * 1000;
            const sideTitles = new Map([...text.matchAll(/side_question_titles:\s*\{\s*key:\s*"([^"]+)"\s+value:\s*"((?:[^"\\]|\\.)*)"\s*\}/g)]
              .map((m) => [m[1], unescapeText(m[2])]));
            const items = [[cid, { title, archived, viewedAtMs, mtimeMs: info.mtimeMs }]];
            for (const [, id] of text.matchAll(/side_question_cascade_ids:\s*"([^"]+)"/g)) {
              if (validCid(id)) items.push([id, { title: sideTitles.get(id), archived, isBtw: true, parentId: cid, parentTitle: title }]);
            }
            cached = { stamp: stamp(info), items };
            cache.set(cid, cached);
          }
          seen.add(cid);
          for (const pair of cached.items) records.set(...pair);
        } catch {
          // Antigravity can replace an annotation between stat and open.
        }
      }
    } finally {
      dir.closeSync();
    }
  } catch {
    // Antigravity may not have created its annotations directory yet.
  }
  for (const cid of cache.keys()) if (!seen.has(cid)) cache.delete(cid);
  return records;
}

export function createReconciler(root) {
  const annotationCache = new Map();
  let sqlite;
  let dbStamp;
  let rows = new Map();
  const db = path.join(root, 'conversation_summaries.db');

  async function readSummaries() {
    const info = stat(db);
    if (!info) {
      rows = new Map();
      dbStamp = undefined;
      return false;
    }
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 13)) return false;
    sqlite ??= import('node:sqlite').catch(() => null);
    const api = await sqlite;
    if (!api) return false;
    const wal = stat(db + '-wal');
    const current = stamp(info) + '/' + stamp(wal);
    if (dbStamp !== current) {
      try {
        if (!hasRequiredSidecars(db, wal)) return dbStamp !== undefined;
        const conn = new api.DatabaseSync(db, { readOnly: true });
        try {
          const cols = new Set(conn.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
          const modExpr = cols.has('last_modified_time') ? 'last_modified_time' : 'NULL AS last_modified_time';
          const killedExpr = cols.has('killed') ? 'killed' : '0 AS killed';
          const fresh = conn.prepare(`SELECT conversation_id, substr(title,1,256) AS title, parent_conversation_id, status, not_fully_idle, substr(workspace_uris,1,4096) AS workspace_uris, ${modExpr}, ${killedExpr} FROM conversation_summaries LIMIT 2000`).all();
          rows = new Map(fresh.filter((row) => validCid(row.conversation_id)).map((row) => {
            const previous = rows.get(row.conversation_id);
            const sameState = previous?.status === row.status && previous?.not_fully_idle === row.not_fully_idle;
            const lastModifiedMs = parseDbTimeMs(row.last_modified_time);
            return [row.conversation_id, {
              ...row,
              killed: Boolean(row.killed),
              lastModifiedMs,
              updatedAtMs: lastModifiedMs || (sameState ? previous.updatedAtMs : Math.max(info.mtimeMs, wal?.mtimeMs ?? 0))
            }];
          }));
          dbStamp = current;
        } finally {
          conn.close();
        }
      } catch {
        // Keep the last successful scan on SQLITE_BUSY and retry on the next poll.
      }
    }
    return dbStamp !== undefined;
  }

  async function scan() {
    const usingSQLite = await readSummaries();
    const anns = annotations(root, annotationCache);
    return { anns, rows, mode: usingSQLite ? 'hooks-annotations-and-sqlite' : 'hooks-and-annotations' };
  }

  function reconcile(tasks, { anns, rows }, now) {
    const childrenByParent = new Map();
    for (const row of rows.values()) {
      if (!row.parent_conversation_id) continue;
      let list = childrenByParent.get(row.parent_conversation_id);
      if (!list) {
        list = [];
        childrenByParent.set(row.parent_conversation_id, list);
      }
      list.push(row.conversation_id);
    }

    const suspendedActivity = (rootId, rootRow, ann) => {
      if (!rootRow || rootRow.parent_conversation_id || rootRow.killed
          || rootRow.status !== 'CASCADE_RUN_STATUS_IDLE' || !rootRow.not_fully_idle || ann?.archived) {
        return { active: false, hasRunningDescendant: false, treeLastActivityMs: 0 };
      }
      let maxTs = rootRow.lastModifiedMs || 0;
      let hasRunningDesc = false;
      const stack = [...(childrenByParent.get(rootId) ?? [])];
      const seen = new Set([rootId]);
      while (stack.length) {
        const childId = stack.pop();
        if (seen.has(childId)) continue;
        seen.add(childId);
        const child = rows.get(childId);
        if (child && !child.killed) {
          if (child.lastModifiedMs > maxTs) maxTs = child.lastModifiedMs;
          if (child.status === 'CASCADE_RUN_STATUS_RUNNING') hasRunningDesc = true;
        }
        const nested = childrenByParent.get(childId);
        if (nested) stack.push(...nested);
      }
      const fresh = hasRunningDesc || (maxTs > 0 && now - maxTs <= suspendedWindowMs);
      return { active: fresh, hasRunningDescendant: hasRunningDesc, treeLastActivityMs: maxTs };
    };

    const result = [];
    const bgItems = [];
    for (const id of new Set([...tasks.keys(), ...rows.keys()])) {
      const ann = anns.get(id);
      const row = rows.get(id);
      const task = tasks.get(id);
      if (task?.state === 'idle' || task?.isSubagent || ann?.archived || (row?.parent_conversation_id && !ann?.isBtw && !task?.isBtw)) continue;
      if (task?.state === 'ready' && !task.isBtw && now - task.updatedAtMs >= 2000 && ann?.viewedAtMs >= task.updatedAtMs - 1000) continue;

      const susp = suspendedActivity(id, row, ann);
      const rowState = row?.status === 'CASCADE_RUN_STATUS_RUNNING'
        ? 'running'
        : susp.active ? 'background' : null;
      if (!task && !rowState) continue;

      let project = task?.project;
      if (!project && row?.workspace_uris) {
        try {
          project = path.basename(new URL(JSON.parse(row.workspace_uris)[0]).pathname) || '';
        } catch {
          // Older workspaces may not have a usable URI.
        }
      }
      const rootMs = row?.lastModifiedMs || Math.min(row?.updatedAtMs ?? now, ann?.mtimeMs ?? row?.updatedAtMs ?? now);
      const updatedAtMs = task?.updatedAtMs ?? rootMs;

      let state = task?.state ?? rowState;
      let detail = task?.detail || (state === 'background' ? (susp.hasRunningDescendant ? '子任务后台运行中' : '长期挂起中') : '运行中');

      if (task?.state === 'background') {
        if (row?.status === 'CASCADE_RUN_STATUS_RUNNING') {
          state = 'running';
          detail = '运行中';
        } else if (row && !susp.active) {
          continue;
        } else if (susp.active) {
          detail = susp.hasRunningDescendant ? '子任务后台运行中' : '长期挂起中';
        }
      } else if (task?.state === 'running' && row?.status === 'CASCADE_RUN_STATUS_IDLE' && now - updatedAtMs > 10_000) {
        if (row.not_fully_idle) {
          if (!susp.active) continue;
          state = 'background';
          detail = susp.hasRunningDescendant ? '子任务后台运行中' : '长期挂起中';
        } else if (!task.isBtw && (ann?.viewedAtMs >= updatedAtMs - 1000 || now - updatedAtMs > 4 * hour)) {
          continue;
        }
      }

      const item = {
        conversationId: id,
        ...task,
        state,
        detail,
        project,
        updatedAtMs,
        title: ann?.title || row?.title || task?.title,
        isBtw: ann?.isBtw ?? task?.isBtw,
        parentId: ann?.parentId ?? task?.parentId,
        parentTitle: ann?.parentTitle ?? task?.parentTitle
      };
      if (item.state === 'running' && now - updatedAtMs > 2 * hour && row?.status !== 'CASCADE_RUN_STATUS_RUNNING') continue;
      if ((item.state === 'needs_input' || item.state === 'error') && now - updatedAtMs > 24 * hour) continue;
      if (item.state === 'ready' && now - updatedAtMs > 4 * hour) continue;
      if (item.state === 'background') {
        if (!susp.active && now - updatedAtMs > 72 * hour) continue;
        bgItems.push({ item, sortTs: susp.treeLastActivityMs || updatedAtMs });
      } else {
        result.push(item);
      }
    }
    bgItems.sort((a, b) => b.sortTs - a.sortTs);
    for (const entry of bgItems.slice(0, maxBackgroundGhosts)) result.push(entry.item);
    return result;
  }

  return { scan, reconcile };
}
