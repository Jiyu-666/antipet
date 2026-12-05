import fs from 'node:fs';
import path from 'node:path';

export const validCid = (id) => typeof id === 'string' && /^[0-9a-f-]{8,64}$/i.test(id);
const hour = 3_600_000;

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
          const fresh = conn.prepare('SELECT conversation_id, substr(title,1,256) AS title, parent_conversation_id, status, not_fully_idle, substr(workspace_uris,1,4096) AS workspace_uris FROM conversation_summaries LIMIT 2000').all();
          rows = new Map(fresh.filter((row) => validCid(row.conversation_id)).map((row) => {
            const previous = rows.get(row.conversation_id);
            const sameState = previous?.status === row.status && previous?.not_fully_idle === row.not_fully_idle;
            return [row.conversation_id, {
              ...row,
              updatedAtMs: sameState ? previous.updatedAtMs : Math.max(info.mtimeMs, wal?.mtimeMs ?? 0)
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
    const result = [];
    for (const id of new Set([...tasks.keys(), ...rows.keys()])) {
      const ann = anns.get(id);
      const row = rows.get(id);
      const task = tasks.get(id);
      if (task?.state === 'idle' || task?.isSubagent || ann?.archived || (row?.parent_conversation_id && !ann?.isBtw && !task?.isBtw)) continue;
      if (task?.state === 'ready' && !task.isBtw && now - task.updatedAtMs >= 2000 && ann?.viewedAtMs >= task.updatedAtMs - 1000) continue;

      const state = row?.status === 'CASCADE_RUN_STATUS_RUNNING' ? 'running' : row?.not_fully_idle ? 'background' : null;
      // A summary has no per-row update time. Recover active work, but let explicit hook state win.
      if (!task && !state) continue;
      let project = task?.project;
      if (!project && row?.workspace_uris) {
        try {
          project = path.basename(new URL(JSON.parse(row.workspace_uris)[0]).pathname) || '';
        } catch {
          // Older workspaces may not have a usable URI.
        }
      }
      const updatedAtMs = task?.updatedAtMs ?? Math.min(row.updatedAtMs, ann?.mtimeMs ?? row.updatedAtMs);
      const item = {
        conversationId: id, state, detail: state === 'running' ? '运行中' : '后台任务仍在运行',
        ...task, project, updatedAtMs, title: ann?.title || row?.title || task?.title,
        isBtw: ann?.isBtw ?? task?.isBtw, parentId: ann?.parentId ?? task?.parentId,
        parentTitle: ann?.parentTitle ?? task?.parentTitle
      };
      if (item.state === 'running' && now - updatedAtMs > 5 * 60_000) {
        item.state = 'background';
        item.detail = '长时间运行中';
      }
      if (item.state === 'background' && now - updatedAtMs > 72 * hour) continue;
      result.push(item);
    }
    return result;
  }

  return { scan, reconcile };
}
