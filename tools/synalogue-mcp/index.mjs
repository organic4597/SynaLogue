#!/usr/bin/env node
/**
 * SynaLogue MCP stdio-to-Streamable-HTTP adapter and one-line connector
 * (zero dependencies, Node 20+, a single file so one hash covers it).
 *
 *   node index.mjs                     run as an MCP stdio server
 *   node index.mjs connect --url U --client opencode|antigravity|print [--name N]
 *                  [--config PATH] [--token-file PATH] [--label L]
 *                  [--skill-sha256 HEX] [--agent ID] [--replace]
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
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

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
      const result = await forwardMcp(msg);
      if (msg.id !== undefined) reply(result);
    } catch (err) {
      if (msg.id !== undefined) {
        reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
      }
    }
  });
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
    servers(doc) {
      const mcp = (doc.mcp ??= {});
      if (!isObject(mcp) || Object.keys(mcp).some((k) => k !== 'servers' && k !== 'timeout')) {
        throw new UserError('OpenCode V2 형식(mcp.servers)이 아닌 설정입니다.');
      }
      return (mcp.servers ??= {});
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
    servers: (doc) => (doc.mcpServers ??= {}),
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
  if (raw?.trim()) {
    try {
      doc = JSON.parse(raw);
    } catch {
      throw new UserError(
        `${path}을(를) 해석할 수 없어 수정하지 않습니다 (주석·후행 쉼표가 있는 JSONC 포함).`,
      );
    }
  }
  const original = JSON.stringify(doc);
  const servers = isObject(doc) ? client.servers(doc) : null;
  if (!isObject(servers)) throw new UserError(`${path}의 형식이 예상과 달라 수정하지 않습니다.`);
  if (raw !== null) accessSync(path, constants.W_OK);
  return { path, raw, doc, servers, original };
}

const isOurs = (entry) => JSON.stringify(entry ?? null).includes('"SYNALOGUE_TOKEN_FILE"');

function backup(path, raw) {
  const copy = `${path}.bak-synalogue-${stamp()}`;
  writeFileSync(copy, raw, { flag: 'wx', mode: 0o600 });
  return copy;
}

function saveConfig({ path, raw, doc, original }) {
  if (raw !== null && JSON.stringify(doc) === original) return null;
  const copy = raw === null ? null : backup(path, raw);
  const indent = /^([ \t]+)"/m.exec(raw ?? '')?.[1] ?? 2;
  const mode = raw === null ? 0o600 : statSync(path).mode & 0o777;
  writeAtomic(path, `${JSON.stringify(doc, null, indent)}\n`, mode);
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
  const client = CLIENTS[options.client];
  const snippet = () =>
    JSON.stringify(
      { mcpServers: { [options.name]: CLIENTS.antigravity.entry(script, environment) } },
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
      console.error(`직접 넣을 설정(형식은 클라이언트에 맞게):\n${snippet()}`);
      console.error('--client print로 토큰만 발급받을 수 있습니다.');
      throw err;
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
    console.log(`MCP 클라이언트 설정에 추가하세요 (${hostname()}):\n${snippet()}`);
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
  config.servers[options.name] = { ...(isOurs(existing) && existing), ...entry, [client.envKey]: env };
  const copy = saveConfig(config);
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
    delete config.servers[options.name];
    const copy = saveConfig(config);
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
