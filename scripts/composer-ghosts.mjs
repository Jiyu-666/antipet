#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULTS = { enabled: false, count: 3, placement: 'top-edge', motion: 'calm', size: 22, opacity: 0.92 };
const START = '/* ANTIPET-COMPOSER-GHOSTS:START */';
const END = '/* ANTIPET-COMPOSER-GHOSTS:END */';
const SEPARATOR = Buffer.from('\n\n');
const TEMPLATE_DIR = new URL('../modules/composer-ghosts/', import.meta.url);
const OPTIONS = {
  count: { valid: (v) => Number.isInteger(v) && v >= 1 && v <= 5, expected: 'an integer from 1 to 5' },
  placement: { valid: (v) => ['top-edge', 'inside'].includes(v), expected: 'top-edge or inside' },
  motion: { valid: (v) => ['calm', 'active', 'still'].includes(v), expected: 'calm, active, or still' },
  size: { valid: (v) => Number.isInteger(v) && v >= 16 && v <= 32, expected: 'an integer from 16 to 32' },
  opacity: { valid: (v) => Number.isFinite(v) && v >= 0.2 && v <= 1, expected: 'a number from 0.2 to 1.0' }
};

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

function validate(name, value, code) {
  const { valid, expected } = OPTIONS[name];
  if (!valid(value)) throw error(code, `--${name} must be ${expected}`);
  return value;
}

function parseArgs([command, ...args]) {
  if (!['status', 'on', 'off', 'config'].includes(command)) {
    throw error('INVALID_ARGUMENT', 'Usage: composer-ghosts.mjs <status|on|off|config> [--count N] [--placement MODE] [--motion MODE] [--size PX] [--opacity N]');
  }
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const name = flag.slice(2);
    const value = args[i + 1];
    if (!['on', 'config'].includes(command) || !flag.startsWith('--') || !Object.hasOwn(OPTIONS, name)) {
      throw error('INVALID_ARGUMENT', `Unexpected argument for ${command}: ${flag}`);
    }
    if (!value || value.startsWith('--')) throw error('INVALID_ARGUMENT', `Missing value for ${flag}`);
    const parsed = typeof DEFAULTS[name] === 'number'
      ? (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : NaN)
      : value;
    options[name] = validate(name, parsed, 'INVALID_ARGUMENT');
  }
  return { command, options };
}

function readOptional(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function readConfig(data) {
  if (data === null) return { ...DEFAULTS };
  let saved;
  try {
    saved = JSON.parse(data);
  } catch {
    throw error('INVALID_CONFIG', 'composer-ghosts.json must contain valid JSON');
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)
      || (Object.hasOwn(saved, 'enabled') && typeof saved.enabled !== 'boolean')) {
    throw error('INVALID_CONFIG', 'composer-ghosts.json must be an object with a boolean enabled option');
  }
  const config = { ...DEFAULTS, enabled: saved.enabled ?? DEFAULTS.enabled };
  for (const name of Object.keys(OPTIONS)) {
    if (Object.hasOwn(saved, name)) config[name] = validate(name, saved[name], 'INVALID_CONFIG');
  }
  return config;
}

function findFence(data, file) {
  if (data === null) return null;
  const start = data.indexOf(START);
  const end = data.indexOf(END);
  if (start === -1 && end === -1) return null;
  if (start === -1 || end < start + START.length
      || start !== data.lastIndexOf(START) || end !== data.lastIndexOf(END)) {
    throw error('INVALID_FENCE', `Expected one complete Composer Ghosts block in ${file}`);
  }
  return { start, end: end + END.length };
}

function installBlock(data, fence, source) {
  const block = Buffer.from(`${START}\n${source.trimEnd()}\n${END}`);
  if (fence) {
    return Buffer.concat([data.subarray(0, fence.start), block, data.subarray(fence.end)]);
  }
  const newline = Buffer.from('\n');
  if (data === null) return Buffer.concat([block, newline]);
  return Buffer.concat([data, SEPARATOR, block, newline]);
}

function removeBlock(data, fence) {
  if (!fence) return data;
  // Remove precisely the separator and final newline added by installBlock.
  let { start, end } = fence;
  if (start >= SEPARATOR.length && data.subarray(start - SEPARATOR.length, start).equals(SEPARATOR)) {
    start -= SEPARATOR.length;
  }
  if (data[end] === 10) end += 1;
  if (fence.start === 0 && end === data.length) return null;
  return Buffer.concat([data.subarray(0, start), data.subarray(end)]);
}

function writeAtomic(file, previous, next) {
  if (next === previous || (next && previous?.equals(next))) return false;
  const linked = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
  if (next === null && !linked) {
    fs.unlinkSync(file);
    return true;
  }
  // Resolve existing symlinks so a local custom-file link survives a rewrite.
  const target = linked ? fs.realpathSync(file) : file;
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  const mode = previous === null ? 0o600 : fs.statSync(target).mode & 0o777;
  const fd = fs.openSync(temp, 'wx', mode);
  try {
    try {
      fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, next ?? Buffer.alloc(0));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return true;
}

export function runComposerGhosts(args, env = process.env) {
  const { command, options } = parseArgs(args);
  const supportDir = path.resolve(env.ANTIPET_SUPPORT_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'DeskPet'));
  const userDir = path.resolve(env.ANTIPET_THEME_PATCH_USER_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'theme-patch', 'user'));
  const paths = {
    supportDir,
    userDir,
    config: path.join(supportDir, 'composer-ghosts.json'),
    css: path.join(userDir, 'custom.css'),
    js: path.join(userDir, 'custom.js')
  };
  const previousConfig = readOptional(paths.config);
  const config = { ...readConfig(previousConfig), ...options };
  if (command === 'on') config.enabled = true;
  if (command === 'off') config.enabled = false;

  const write = command === 'on' || command === 'off' || Object.keys(options).length > 0;
  const userDirExists = fs.statSync(userDir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  if (write && config.enabled && !userDirExists) {
    throw error('THEME_PATCH_REQUIRED',
      `Composer Ghosts requires chuanban-antigravity-theme-patch (~/.gemini/antigravity/theme-patch/user). User directory not found: ${userDir}`);
  }

  const files = ['css', 'js'].map((type) => {
    const file = paths[type];
    const data = userDirExists ? readOptional(file) : null;
    const fence = findFence(data, file);
    return { type, file, data, fence };
  });

  if (write) {
    const updateBlocks = command !== 'config' || config.enabled;
    const updates = updateBlocks ? files.map(({ type, data, fence }) => {
      if (!config.enabled) return removeBlock(data, fence);
      let source = fs.readFileSync(new URL(`ghosts.${type}`, TEMPLATE_DIR), 'utf8');
      if (type === 'js') source = source.replace("'__ANTIPET_GHOSTS_CONFIG__'", JSON.stringify(config));
      return installBlock(data, fence, source);
    }) : [];
    const writes = updates.map((next, i) => ({ file: files[i].file, previous: files[i].data, next }));
    writes.push({ file: paths.config, previous: previousConfig, next: Buffer.from(JSON.stringify(config, null, 2) + '\n') });
    fs.mkdirSync(supportDir, { recursive: true });
    const applied = [];
    try {
      for (const { file, previous, next } of writes) {
        if (writeAtomic(file, previous, next)) applied.push({ file, previous });
      }
      updates.forEach((next, i) => { files[i].fence = findFence(next, files[i].file); });
    } catch (err) {
      for (const { file, previous } of applied.reverse()) {
        try {
          writeAtomic(file, readOptional(file), previous);
        } catch {
          // Keep restoring other files and report the original error.
        }
      }
      throw err;
    }
  }

  const blocks = Object.fromEntries(files.map(({ type, fence }) => [type, fence !== null]));
  return { ok: true, enabled: config.enabled, installed: blocks.css && blocks.js, config, paths, blocks };
}

export function composerGhostsCli(args) {
  try {
    console.log(JSON.stringify(runComposerGhosts(args), null, 2));
    return 0;
  } catch (err) {
    console.error(JSON.stringify({ ok: false, code: err.code ?? 'COMPOSER_GHOSTS_ERROR', error: err.message }));
    return 1;
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1])
    && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = composerGhostsCli(process.argv.slice(2));
}
