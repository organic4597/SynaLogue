#!/usr/bin/env node
/**
 * SynaLogue MCP stdio-to-Streamable-HTTP adapter and one-line connector
 * (zero dependencies, Node 20+, a single file so one hash covers it).
 *
 *   node index.mjs                     run as an MCP stdio server
 *   node index.mjs connect --url U --client opencode|antigravity|print [--name N]
 *                  [--config PATH] [--token-file PATH] [--label L]
 *                  [--skill-sha256 HEX] [--agent ID] [--work-dir PATH] [--replace]
 *   node index.mjs remove  --client opencode|antigravity --name N [--config PATH]
 *
 * The one-time enrollment code is read from a hidden prompt (or stdin), never argv.
 *
 * Adapter environment variables:
 *   SYNALOGUE_URL                 Base URL (https; http only for localhost)
 *   SYNALOGUE_TOKEN_FILE          JSON token file (0600); wins over the token variables
 *   SYNALOGUE_AGENT_TOKEN         Bearer access token (syna_agt_...)
 *   SYNALOGUE_AGENT_REFRESH_TOKEN Rotating refresh token (syna_rft_...)
 *   SYNALOGUE_ENROLLMENT_CODE     One-time code for first-start bootstrap
 *   SYNALOGUE_ORIGIN_LABEL        Host label sent during enrollment exchange
 *   SYNALOGUE_WORK_DIR            The only folder upload_file may read from; unset = no file reads
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const HTTP_TIMEOUT_MS = 20_000;
const LOCK_STALE_MS = 60_000; // must stay above HTTP_TIMEOUT_MS
const LOCK_WAIT_MS = 75_000;

class UserError extends Error {}

const expandHome = (path) => resolve(path.replace(/^~(?=$|\/)/, homedir()));
const warn = (message) => process.stderr.write(`[synalogue-mcp] ${message}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function checkUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new UserError(`SynaLogue URL이 올바르지 않습니다: ${value}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new UserError('SynaLogue URL은 https여야 합니다 (http는 localhost만 허용).');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new UserError('SynaLogue URL에는 계정 정보, 쿼리, 해시를 넣을 수 없습니다.');
  }
  return url.href.replace(/\/+$/, '');
}

// Redirects are refused: they would replay the code or refresh token elsewhere.
const request = (url, options = {}) =>
  fetch(url, { redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), ...options });

const postJson = (url, body) =>
  request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

function writeAtomic(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', mode);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// ---------------------------------------------------------------- token file

function readTokens(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UserError(`토큰 파일을 해석할 수 없습니다: ${path}`);
  }
}

const sameUrl = (a, b) => {
  try {
    return checkUrl(a) === b;
  } catch {
    return false;
  }
};

/** Tokens are only ever sent to the server that issued them. Old files carry no url. */
const foreign = (data, url) => Boolean(data?.url) && !sameUrl(data.url, url);

function saveTokens(path, url, data) {
  writeAtomic(
    path,
    `${JSON.stringify(
      {
        url,
        server_id: data.server_id,
        agent_id: data.agent_id,
        access_token: data.access_token,
        refresh_token: data.refresh_token || undefined,
        updated_at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    0o600,
  );
}

/** Keep termination signals from landing between "server rotated" and "token saved". */
let critical = 0;
let pendingExit = null;
function deferSignals() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(signal, () => {
      if (critical) pendingExit = code;
      else process.exit(code);
    });
  }
}

function tryCreate(path, content) {
  try {
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

function isStale(lock) {
  try {
    if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) return true;
    const [pid, host] = readFileSync(lock, 'utf8').split(' ');
    if (host !== hostname() || !Number(pid)) return false;
    process.kill(Number(pid), 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

/** Cross-process mutex for one token file. */
async function withLock(target, run) {
  const lock = `${target}.lock`;
  const owner = `${process.pid} ${hostname()} ${randomUUID()}`;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!tryCreate(lock, owner)) {
    if (isStale(lock)) {
      // Only one waiter may remove it, or it could remove a successor's fresh lock.
      const breaker = `${lock}.break`;
      if (tryCreate(breaker, owner)) {
        try {
          if (isStale(lock)) rmSync(lock, { force: true });
        } finally {
          rmSync(breaker, { force: true });
        }
      } else if (isStale(breaker)) {
        rmSync(breaker, { force: true });
      }
    }
    if (Date.now() > deadline) throw new UserError(`토큰 파일 잠금을 얻지 못했습니다: ${lock}`);
    await sleep(25 + Math.random() * 50);
  }
  critical++;
  try {
    return await run();
  } finally {
    try {
      if (readFileSync(lock, 'utf8') === owner) rmSync(lock);
    } catch {
      /* already gone */
    }
    critical--;
    if (!critical && pendingExit !== null) process.exit(pendingExit);
  }
}

// -------------------------------------------------------------- upload files

const MAX_UPLOAD_BYTES = 1024 * 1024;
const isMarkdown = (path) => /\.md$/i.test(path);

/** Read one .md file from inside the work directory, after resolving every symlink. */
function readWorkFile(path) {
  const configured = (process.env.SYNALOGUE_WORK_DIR || '').trim();
  if (!configured) {
    throw new UserError('SYNALOGUE_WORK_DIR이 설정되지 않아 로컬 파일을 읽지 않습니다.');
  }
  let root;
  try {
    root = realpathSync(expandHome(configured));
  } catch {
    throw new UserError('SYNALOGUE_WORK_DIR 폴더를 열 수 없습니다.');
  }
  // A work directory containing the home folder would expose tokens and settings.
  const home = relative(root, realpathSync(homedir()));
  if (!home || (!home.startsWith('..') && !isAbsolute(home))) {
    throw new UserError('SYNALOGUE_WORK_DIR은 홈 폴더나 그 상위 폴더일 수 없습니다.');
  }
  if (typeof path !== 'string' || !isMarkdown(path)) {
    throw new UserError('.md 파일만 올릴 수 있습니다.');
  }
  let target;
  try {
    target = realpathSync(resolve(root, path));
  } catch {
    throw new UserError(`파일이 없습니다: ${path}`);
  }
  if (!target.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new UserError('작업 폴더 밖의 파일은 올릴 수 없습니다.');
  }
  if (!isMarkdown(target)) throw new UserError('.md 파일만 올릴 수 있습니다.');
  // NOFOLLOW/NONBLOCK: a swapped-in link or FIFO must not be followed or block.
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    // A second hard link may be another name for a file outside the folder.
    if (!info.isFile() || info.nlink > 1) throw new UserError('일반 파일만 올릴 수 있습니다.');
    if (info.size > MAX_UPLOAD_BYTES) throw new UserError('파일은 1MiB 이하여야 합니다.');
    const buffer = Buffer.alloc(info.size);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        buffer.subarray(0, length),
      );
    } catch {
      throw new UserError('UTF-8 텍스트가 아닙니다.');
    }
    if (content.includes('\0')) throw new UserError('텍스트가 아닌 내용은 올릴 수 없습니다.');
    return { filename: basename(path), content };
  } finally {
    closeSync(fd);
  }
}

/** Offer `path` in place of `content`: the adapter reads the file itself. */
function describeUpload(reply) {
  const tool = reply?.result?.tools?.find((t) => t.name === 'upload_file');
  if (!tool) return reply;
  tool.description +=
    ' This adapter can read the file for you: pass `path` (inside SYNALOGUE_WORK_DIR) instead of filename and content.';
  tool.inputSchema.properties.path = {
    type: 'string',
    description: '.md file inside the configured work directory',
  };
  tool.inputSchema.required = [];
  return reply;
}

// ------------------------------------------------------------------- adapter

async function runAdapter() {
  const baseUrl = checkUrl((process.env.SYNALOGUE_URL || '').trim());
  const rawTokenFile = (process.env.SYNALOGUE_TOKEN_FILE || '').trim();
  const tokenFile = rawTokenFile ? expandHome(rawTokenFile) : '';
  let accessToken = (process.env.SYNALOGUE_AGENT_TOKEN || '').trim();
  let refreshToken = (process.env.SYNALOGUE_AGENT_REFRESH_TOKEN || '').trim();
  const enrollmentCode = (process.env.SYNALOGUE_ENROLLMENT_CODE || '').trim();
  const originLabel = (process.env.SYNALOGUE_ORIGIN_LABEL || '').trim();
  let fromFile = false;
  let target = {}; // server_id / agent_id, kept across rotations
  let blocked = '';

  const adopt = (data) => {
    accessToken = data.access_token || '';
    refreshToken = data.refresh_token || '';
    target = { server_id: data.server_id, agent_id: data.agent_id };
    fromFile = true;
  };

  function refuseForeign(data) {
    if (!foreign(data, baseUrl)) return false;
    blocked = `토큰 파일이 다른 서버(${data.url})의 것이라 사용하지 않습니다. 웹의 '에이전트 연결'에서 다시 연결하세요.`;
    accessToken = '';
    refreshToken = '';
    warn(blocked);
    return true;
  }

  // The file holds the newest rotation; a token left in the client config is older.
  function loadTokenFile() {
    if (!tokenFile) return;
    try {
      const data = readTokens(tokenFile);
      if (refuseForeign(data)) return;
      if (data?.access_token || data?.refresh_token) adopt(data);
    } catch (err) {
      warn(`WARN: ${err.message}`);
    }
  }

  function persist(data) {
    if (!tokenFile) return;
    try {
      if (foreign(readTokens(tokenFile), baseUrl)) return; // replaced by another connection
      saveTokens(tokenFile, baseUrl, data);
      fromFile = true;
    } catch (err) {
      warn(`WARN: Failed to persist ${tokenFile}: ${err.message}`);
    }
  }

  const locked = (run) => (tokenFile ? withLock(tokenFile, run) : run());

  async function rotate() {
    if (!refreshToken) return false;
    const res = await postJson(`${baseUrl}/api/v1/agent-sessions/refresh`, {
      refresh_token: refreshToken,
    });
    if (!res.ok) {
      warn(`Refresh failed (${res.status})`);
      return false;
    }
    const data = await res.json();
    if (!data.access_token) return false;
    accessToken = data.access_token;
    refreshToken = data.refresh_token || refreshToken;
    target = {
      server_id: data.server_id ?? target.server_id,
      agent_id: data.agent_id ?? target.agent_id,
    };
    persist({ ...target, access_token: accessToken, refresh_token: refreshToken });
    return true;
  }

  // Get an access token other than the rejected one, rotating only if nobody else did.
  let recovering = null;
  function recover(rejected) {
    if (accessToken !== rejected) return true;
    recovering ??= locked(async () => {
      const disk = tokenFile ? readTokens(tokenFile) : null;
      if (refuseForeign(disk)) return false;
      if (disk?.access_token && disk.access_token !== rejected) {
        adopt(disk);
        return true;
      }
      if (disk?.refresh_token) refreshToken = disk.refresh_token;
      else if (tokenFile && !disk && fromFile) return false; // removed: do not revive it
      return rotate();
    }).finally(() => {
      recovering = null;
    });
    return recovering;
  }

  let exchanging = null;
  function bootstrap() {
    exchanging ??= locked(async () => {
      loadTokenFile();
      if (blocked || accessToken || !enrollmentCode) return;
      const res = await postJson(`${baseUrl}/api/v1/agent-sessions/exchange`, {
        enrollment_code: enrollmentCode,
        ...(originLabel ? { origin_label: originLabel } : {}),
      });
      if (!res.ok) {
        throw new Error(`Enrollment exchange failed (${res.status}): ${await res.text()}`);
      }
      const data = await res.json();
      accessToken = data.access_token || '';
      refreshToken = data.refresh_token || '';
      persist(data);
    }).finally(() => {
      exchanging = null;
    });
    return exchanging;
  }

  async function forwardMcp(payload) {
    const fail = (code, message) => ({
      jsonrpc: '2.0',
      id: payload.id ?? null,
      error: { code, message },
    });
    if (!accessToken && !blocked) await bootstrap();
    if (blocked) return fail(-32001, blocked);
    if (!accessToken) {
      return fail(
        -32001,
        'SYNALOGUE_AGENT_TOKEN (or SYNALOGUE_ENROLLMENT_CODE) is not configured.',
      );
    }
    let used;
    const doPost = () => {
      used = accessToken;
      return request(`${baseUrl}/mcp`, {
        method: 'POST',
        // Long tool calls are allowed; only token requests are time-boxed.
        signal: undefined,
        headers: {
          Authorization: `Bearer ${used}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
    };
    let res = await doPost();
    // Twice: the token adopted from disk may itself have expired.
    for (let attempt = 0; attempt < 2 && res.status === 401; attempt++) {
      if (!(await recover(used))) break;
      res = await doPost();
    }
    if (!res.ok) {
      if (blocked) return fail(-32001, blocked);
      const text = await res.text();
      const hint =
        res.status === 401
          ? " 연결이 만료되었거나 끊겼습니다. 웹의 '에이전트 연결'에서 다시 연결하세요."
          : '';
      return fail(-32000, `SynaLogue /mcp HTTP ${res.status}: ${text.slice(0, 300)}${hint}`);
    }
    return res.json();
  }

  deferSignals();
  loadTokenFile();

  const reply = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      reply({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` },
      });
      return;
    }
    // JSON-RPC notifications have no `id` and expect no response.
    if (msg.id === undefined && String(msg.method).startsWith('notifications/')) return;
    try {
      const args = msg.params?.arguments;
      if (
        msg.method === 'tools/call' &&
        msg.params?.name === 'upload_file' &&
        args?.path !== undefined
      ) {
        try {
          const { path, content, ...rest } = args;
          if (content !== undefined) throw new UserError('path와 content를 함께 넣지 마세요.');
          msg.params.arguments = { ...rest, ...readWorkFile(path) };
        } catch (err) {
          const text = err instanceof UserError ? err.message : '파일을 읽지 못했습니다.';
          if (msg.id !== undefined) {
            const result = { content: [{ type: 'text', text }], isError: true };
            reply({ jsonrpc: '2.0', id: msg.id, result });
          }
          return;
        }
      }
      let result = await forwardMcp(msg);
      if (msg.method === 'tools/list') result = describeUpload(result);
      if (msg.id !== undefined) reply(result);
    } catch (err) {
      if (msg.id !== undefined) {
        reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
      }
    }
  });
}

// ------------------------------------------------------------------- JSONC
// Comments and trailing commas are normal in OpenCode's config. It is edited in place, one
// member at a time, so everything else (comments, layout) stays byte for byte.

const JSONC_TRIVIA = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y;
const JSONC_SCALAR = /"(?:[^"\\\u0000-\u001f]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/** Value tree with source positions; anything but comments and trailing commas is an error. */
function parseJsonc(text) {
  let pos = text.startsWith('\uFEFF') ? 1 : 0;
  const fail = (at = pos) => {
    throw Object.assign(new SyntaxError('JSONC'), { line: text.slice(0, at).split('\n').length });
  };
  const match = (pattern) => {
    pattern.lastIndex = pos;
    const found = pattern.exec(text)?.[0];
    if (found !== undefined) pos = pattern.lastIndex;
    return found;
  };
  const skip = () => match(JSONC_TRIVIA);
  const eat = (char) => (text[pos] === char ? (pos++, true) : false);
  function value(depth) {
    if (depth > 100) fail();
    skip();
    const start = pos;
    const close = { '{': '}', '[': ']' }[text[pos]];
    if (!close) {
      const raw = match(JSONC_SCALAR) ?? fail();
      return { start, end: pos, value: JSON.parse(raw) };
    }
    pos++;
    const object = close === '}';
    const members = [];
    const entries = [];
    for (;;) {
      skip();
      if (eat(close)) break;
      const at = pos;
      let key = members.length;
      if (object) {
        const raw = text[pos] === '"' ? match(JSONC_SCALAR) : undefined;
        key = JSON.parse(raw ?? fail());
        if (members.some((m) => m.key === key)) fail(at);
        skip();
        if (!eat(':')) fail();
      }
      const node = value(depth + 1);
      entries.push([key, node.value]);
      skip();
      const comma = text[pos] === ',' ? pos++ : -1;
      members.push({ key, start: at, node, comma });
      if (comma < 0) {
        skip();
        if (!eat(close)) fail();
        break;
      }
    }
    const result = object ? Object.fromEntries(entries) : entries.map(([, v]) => v);
    return { start, end: pos, members, value: result };
  }
  skip();
  if (pos === text.length) return null; // nothing but comments
  const root = value(0);
  skip();
  if (pos !== text.length) fail();
  return root;
}

/** Add, replace (value) or delete (undefined) the member at `path`, creating missing parents. */
function editJsonc(text, path, next) {
  const root = parseJsonc(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const unit = /^([ \t]+)"/m.exec(text)?.[1] ?? '  ';
  const indentAt = (at) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1, at))[0];
  const format = (value, indent) =>
    JSON.stringify(value, null, unit).replaceAll('\n', eol + indent);
  const splice = (from, to, insert) => text.slice(0, from) + insert + text.slice(to);
  const wrap = (keys) => keys.reduceRight((inner, key) => ({ [key]: inner }), next);
  if (!root) return `${text}${text.endsWith('\n') ? '' : eol}${format(wrap(path), '')}${eol}`;

  let node = root;
  let depth = 0;
  let member;
  for (; depth < path.length; depth++) {
    member = node.members.find((m) => m.key === path[depth]);
    if (!member || depth === path.length - 1) break;
    node = member.node;
  }

  if (member && next !== undefined) {
    return splice(member.node.start, member.node.end, format(next, indentAt(member.start)));
  }
  if (next === undefined) {
    if (!member) return text;
    const index = node.members.indexOf(member);
    let from = member.start;
    let to = member.comma < 0 ? member.node.end : member.comma + 1;
    // The member had its own line(s): take the line break and indentation with it.
    const lineStart = text.lastIndexOf('\n', from - 1) + 1;
    const rest = /^[ \t]*(\r?\n)/.exec(text.slice(to));
    if (!text.slice(lineStart, from).trim() && rest) {
      from = lineStart;
      to += rest[0].length;
    } else to += /^[ \t]*/.exec(text.slice(to))[0].length;
    let out = splice(from, to, '');
    const previous = node.members[index - 1];
    // It was last and had no comma of its own, so the one before it has to go.
    if (member.comma < 0 && previous) {
      out = out.slice(0, previous.comma) + out.slice(previous.comma + 1);
    }
    const emptied = parseJsonc(out);
    let target = emptied;
    for (const key of path.slice(0, depth)) target = target.members.find((m) => m.key === key).node;
    if (!target.members.length && !out.slice(target.start + 1, target.end - 1).trim()) {
      out = out.slice(0, target.start) + '{}' + out.slice(target.end);
    }
    return out;
  }

  // Insert into the deepest object that exists.
  const key = path[depth];
  const last = node.members.at(-1);
  const close = node.end - 1;
  const outer = indentAt(node.start);
  const indent = last ? indentAt(last.start) || outer + unit : outer + unit;
  const entry = `${JSON.stringify(key)}: ${format(path.length > depth + 1 ? wrap(path.slice(depth + 1)) : next, indent)}`;
  if (!last) {
    const inner = text.slice(node.start + 1, close).trimEnd();
    return splice(node.start + 1, close, `${inner}${eol}${indent}${entry}${eol}${outer}`);
  }
  // After the last member and whatever comment shares its line.
  let at = last.comma < 0 ? last.node.end : last.comma + 1;
  at += /^(?:[ \t]|\/\*[^\r\n]*?\*\/|\/\/[^\r\n]*)*/.exec(text.slice(at))[0].length;
  const newLine = /^\r?\n/.test(text.slice(at));
  const added = `${eol}${indent}${entry}${last.comma < 0 ? '' : ','}${newLine ? '' : eol + outer}`;
  let out = splice(at, at, added);
  if (last.comma < 0) out = out.slice(0, last.node.end) + ',' + out.slice(last.node.end);
  return out;
}

// ----------------------------------------------------------- client settings

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const readText = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

const CLIENTS = {
  opencode: {
    paths() {
      const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode');
      const found = ['opencode.json', 'opencode.jsonc']
        .map((name) => join(dir, name))
        .filter((path) => existsSync(path));
      return {
        configs: found.length ? found : [join(dir, 'opencode.json')],
        skill: join(dir, 'skills/synalogue/SKILL.md'),
      };
    },
    root: ['mcp', 'servers'],
    check(doc) {
      const mcp = doc.mcp ?? {};
      if (!isObject(mcp) || Object.keys(mcp).some((k) => k !== 'servers' && k !== 'timeout')) {
        throw new UserError('OpenCode V2 형식(mcp.servers)이 아닌 설정이라 수정하지 않았습니다.');
      }
    },
    envKey: 'environment',
    entry: (script, environment) => ({
      type: 'local',
      command: [process.execPath, script],
      cwd: '~',
      pool: true,
      environment,
    }),
  },
  antigravity: {
    paths: () => ({
      configs: [join(homedir(), '.gemini/config/mcp_config.json')],
      skill: join(homedir(), '.gemini/config/skills/synalogue/SKILL.md'),
    }),
    root: ['mcpServers'],
    envKey: 'env',
    entry: (script, env) => ({ command: process.execPath, args: [script], env }),
  },
};

function loadConfig(client, explicit) {
  const { configs } = client.paths();
  if (!explicit && configs.length > 1) {
    throw new UserError(`설정 파일이 둘 이상입니다. --config로 지정하세요: ${configs.join(', ')}`);
  }
  let path = explicit ? expandHome(explicit) : configs[0];
  if (existsSync(path)) path = realpathSync(path); // keep symlinked dotfiles linked
  const raw = readText(path);
  let doc = {};
  try {
    doc = parseJsonc(raw ?? '')?.value ?? {};
  } catch (err) {
    throw new UserError(
      `${path}의 ${err.line}번째 줄 근처를 해석할 수 없어 수정하지 않았습니다.`,
    );
  }
  const unexpected = () => new UserError(`${path}의 형식이 예상과 달라 수정하지 않았습니다.`);
  if (!isObject(doc)) throw unexpected();
  client.check?.(doc);
  let servers = doc;
  for (const key of client.root) {
    servers = Object.hasOwn(servers, key) ? servers[key] : {};
    if (!isObject(servers)) throw unexpected();
  }
  if (raw !== null) accessSync(path, constants.W_OK);
  return { path, raw, doc, servers, root: client.root };
}

const isOurs = (entry) => JSON.stringify(entry ?? null).includes('"SYNALOGUE_TOKEN_FILE"');

function backup(path, raw) {
  const copy = `${path}.bak-synalogue-${stamp()}`;
  writeFileSync(copy, raw, { flag: 'wx', mode: 0o600 });
  return copy;
}

/** Write one server entry (or delete it with undefined). Returns the backup path. */
function saveEntry({ path, raw, doc, servers, root }, name, entry) {
  if (raw !== null && isDeepStrictEqual(servers[name], entry)) return null;
  const text = raw?.trim() ? editJsonc(raw, [...root, name], entry) : null;
  // The result must be the old settings with exactly this entry changed.
  const expected = structuredClone(doc);
  let target = expected;
  for (const key of root) target = target[key] ??= {};
  if (entry === undefined) delete target[name];
  else target[name] = entry;
  const next = text ?? `${JSON.stringify(expected, null, 2)}\n`;
  if (!isDeepStrictEqual(parseJsonc(next)?.value, expected)) {
    throw new UserError(`${path}의 구조를 안전하게 고칠 수 없어 수정하지 않았습니다.`);
  }
  const copy = raw === null ? null : backup(path, raw);
  const mode = raw === null ? 0o600 : statSync(path).mode & 0o777;
  writeAtomic(path, next, mode);
  return copy;
}

function parseArgs(argv) {
  if (argv.some((arg) => arg.includes('syna_'))) {
    throw new UserError(
      '등록 코드·토큰은 명령행에 넣지 마세요. 실행 후 입력하거나 표준 입력으로 전달하세요.',
    );
  }
  const known = [
    'url',
    'client',
    'name',
    'config',
    'token-file',
    'label',
    'skill-sha256',
    'agent',
    'work-dir',
  ];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (key === 'replace') options.replace = true;
    else if (argv[i].startsWith('--') && known.includes(key) && argv[i + 1] !== undefined) {
      options[key] = argv[++i];
    } else throw new UserError(`알 수 없는 인자입니다: ${argv[i]}`);
  }
  options.name ??= 'synalogue';
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(options.name)) {
    throw new UserError('--name은 소문자·숫자·._-만 사용할 수 있습니다.');
  }
  if (options.client !== 'print' && !Object.hasOwn(CLIENTS, options.client ?? '')) {
    throw new UserError('--client는 opencode, antigravity, print 중 하나입니다.');
  }
  return options;
}

const defaultTokenFile = (name) => join(homedir(), '.config/synalogue-mcp', `${name}.json`);

function readSecret(prompt) {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    return new Promise((done, fail) => {
      let text = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => (text += chunk));
      stdin.on('error', fail);
      stdin.on('end', () => done(text.split('\n')[0].trim()));
    });
  }
  stderr.write(prompt);
  return new Promise((done) => {
    let text = '';
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          stdin.off('data', onData);
          stdin.setRawMode(false);
          stdin.pause();
          stderr.write('\n');
          // Drop bracketed-paste markers some terminals wrap around pasted text.
          done(text.replace(/\u001b\[20[01]~/g, '').trim());
          return;
        }
        if (char === '\u0003') {
          stdin.setRawMode(false);
          process.exit(130);
        }
        if (char === '\u007f' || char === '\b') text = text.slice(0, -1);
        else text += char;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
  });
}

/** Refuse to overwrite a connection to somewhere else: same name, other server or agent. */
function assertSameTarget(options, url, saved, agentId = options.agent) {
  if (options.replace || !saved) return;
  if (
    !sameUrl(saved.url, url) ||
    (agentId && saved.agent_id && saved.agent_id !== agentId)
  ) {
    throw new UserError(
      `'${options.name}'은(는) 다른 연결(${saved.url ?? '대상 미기록'}, 에이전트 ${saved.agent_id ?? '미상'})이 쓰고 있습니다. ` +
        '--name을 바꾸거나, 덮어쓰려면 --replace를 붙이세요 (이미 코드를 입력했다면 새 코드를 받으세요).',
    );
  }
}

/** The skill is instructions an agent will follow, so it is installed only if it matches. */
async function fetchSkill(url, expected) {
  if (!expected) return null;
  const res = await request(`${url}/agent/synalogue-skill.md`);
  if (!res.ok) throw new UserError(`스킬을 내려받지 못했습니다 (${res.status}).`);
  const text = await res.text();
  if (createHash('sha256').update(text).digest('hex') !== expected.toLowerCase()) {
    throw new UserError('스킬 SHA-256이 다릅니다. 웹에서 연결 명령을 다시 복사하세요.');
  }
  return text;
}

function installSkill(path, text) {
  const current = readText(path);
  if (current === text) return;
  if (current !== null) console.log(`기존 스킬 백업: ${backup(path, current)}`);
  writeAtomic(path, text, 0o644);
  console.log(`스킬 설치: ${path}`);
}

async function connect(argv) {
  const options = parseArgs(argv);
  const url = checkUrl(options.url ?? '');
  const script = fileURLToPath(import.meta.url);
  const tokenFile = expandHome(options['token-file'] ?? defaultTokenFile(options.name));
  const environment = { SYNALOGUE_URL: url, SYNALOGUE_TOKEN_FILE: tokenFile };
  if (options['work-dir']) environment.SYNALOGUE_WORK_DIR = expandHome(options['work-dir']);
  const client = CLIENTS[options.client];
  // The settings to paste by hand, in that client's own shape.
  const snippet = ({ root, entry }) =>
    JSON.stringify(
      root.reduceRight((inner, key) => ({ [key]: inner }), {
        [options.name]: entry(script, environment),
      }),
      null,
      2,
    );

  // Everything that can fail locally fails before the one-time code is spent.
  assertSameTarget(options, url, readTokens(tokenFile));
  let config = null;
  if (client) {
    try {
      config = loadConfig(client, options.config);
      const existing = config.servers[options.name];
      if (existing && !isOurs(existing) && !options.replace) {
        throw new UserError(
          `'${options.name}' 항목이 이미 있습니다. --name을 바꾸거나 --replace를 붙이세요.`,
        );
      }
      const configured = existing?.[client.envKey]?.SYNALOGUE_URL;
      if (isOurs(existing) && configured) {
        assertSameTarget(options, url, { url: configured });
      }
    } catch (err) {
      const path = config?.path ?? options.config ?? client.paths().configs.join(' 또는 ');
      throw new UserError(
        `${err.message}
등록 코드는 사용되지 않았습니다. 다음 중 하나를 하세요.

  1) ${path} 를 고친 뒤, 같은 연결 명령을 다시 실행합니다.
  2) 직접 넣으려면 명령의 --client ${options.client} 를 --client print 로 바꿔 실행해 토큰을 받고,
     아래 내용을 ${path} 의 ${client.root.join('.')} 에 합칩니다.

${snippet(client)}`,
      );
    }
  }
  const skill = client ? await fetchSkill(url, options['skill-sha256']) : null;

  const code = await readSecret(
    '등록 코드 붙여넣기 (화면에 표시되지 않음, 기존 토큰 유지는 Enter): ',
  );
  await withLock(tokenFile, async () => {
    const saved = readTokens(tokenFile);
    assertSameTarget(options, url, saved);
    if (!code) {
      if (!saved?.url || !sameUrl(saved.url, url)) {
        throw new UserError('등록 코드가 필요합니다 (이 서버의 기존 토큰이 없습니다).');
      }
      return;
    }
    if (!/^syna_enr_[A-Za-z0-9_-]+$/.test(code)) {
      throw new UserError('등록 코드 형식이 아닙니다.');
    }
    const res = await postJson(`${url}/api/v1/agent-sessions/exchange`, {
      enrollment_code: code,
      ...(options.label ? { origin_label: options.label } : {}),
    });
    if (!res.ok) {
      throw new UserError(
        `등록 코드 교환 실패 (${res.status}). 만료(10분)·사용된 코드면 웹에서 재발급하세요.`,
      );
    }
    const data = await res.json();
    assertSameTarget(options, url, saved, data.agent_id);
    saveTokens(tokenFile, url, data);
    if (data.connection_lifetime_days === 0) console.log('사용 기한: 직접 끊기 전까지');
    else if (data.connection_expires_at) {
      console.log(`사용 기한: ${data.connection_expires_at.slice(0, 10)}까지`);
    }
  });
  console.log(`토큰 저장(0600): ${tokenFile}`);

  if (!client) {
    console.log(
      `MCP 클라이언트 설정에 추가하세요 (${hostname()}).\n` +
        `Claude Code·Cursor 등:\n${snippet(CLIENTS.antigravity)}\n` +
        `OpenCode:\n${snippet(CLIENTS.opencode)}`,
    );
    return;
  }
  // Re-read: the client may have changed the file while we were waiting for input.
  config = loadConfig(client, options.config);
  const existing = config.servers[options.name];
  const entry = client.entry(script, environment);
  const env = { ...existing?.[client.envKey], ...environment };
  delete env.SYNALOGUE_AGENT_TOKEN;
  delete env.SYNALOGUE_AGENT_REFRESH_TOKEN;
  delete env.SYNALOGUE_ENROLLMENT_CODE;
  const merged = { ...(isOurs(existing) && existing), ...entry, [client.envKey]: env };
  const copy = saveEntry(config, options.name, merged);
  if (copy) console.log(`설정 백업: ${copy}`);
  console.log(`설정 완료: ${config.path} → ${options.name}`);
  if (skill !== null) installSkill(client.paths().skill, skill);
  console.log('클라이언트를 다시 시작하면 연결됩니다.');
}

async function remove(argv) {
  const options = parseArgs(argv);
  const client = CLIENTS[options.client];
  if (!client) throw new UserError('print 모드는 설정을 쓰지 않으므로 제거할 것이 없습니다.');
  const config = loadConfig(client, options.config);
  const entry = config.servers[options.name];
  if (entry && !isOurs(entry) && !options.replace) {
    throw new UserError(`'${options.name}'은(는) 이 도구가 만든 항목이 아닙니다.`);
  }
  let tokenFile = options['token-file'] ?? entry?.[client.envKey]?.SYNALOGUE_TOKEN_FILE;
  tokenFile = expandHome(tokenFile ?? defaultTokenFile(options.name));
  if (entry) {
    const copy = saveEntry(config, options.name, undefined);
    console.log(`설정에서 제거: ${config.path} (백업: ${copy})`);
  }
  if (existsSync(tokenFile)) {
    await withLock(tokenFile, async () => {
      const data = readTokens(tokenFile);
      if (data?.access_token || data?.refresh_token) rmSync(tokenFile);
    });
    console.log(`토큰 파일 삭제: ${tokenFile}`);
  }
  console.log(`스킬은 남겨 둡니다: ${client.paths().skill}`);
  console.log('서버 쪽 접근은 웹의 서버 설정 → 에이전트에서 "회수"해야 끝납니다.');
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'connect') {
    deferSignals();
    await connect(rest);
  } else if (command === 'remove') {
    await remove(rest);
  } else {
    await runAdapter();
  }
} catch (err) {
  process.stderr.write(`[synalogue-mcp] ERROR: ${err.message}\n`);
  process.exit(1);
}
