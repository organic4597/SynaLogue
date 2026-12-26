import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  lstatSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';

// CLI and token-rotation behaviour of the adapter. A fake server reproduces the
// rotation rules of src/modules/agents/oauth.rs, so no SynaLogue instance is needed.

const SCRIPT = resolve(process.cwd(), '../tools/synalogue-mcp/index.mjs');
const SKILL = '---\nname: synalogue\ndescription: test skill\n---\nbody\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

interface Fake {
  url: string;
  exchanges: number;
  refreshes: number;
  revoked: boolean;
  codes: Set<string>;
  issued: string[];
  agent: string;
  seen: string[];
  expireAccess(): void;
  close(): Promise<void>;
}

async function fakeServer(): Promise<Fake> {
  let access = '';
  const refreshTokens = new Map<string, boolean>(); // token -> rotated
  const fake = {
    url: '',
    exchanges: 0,
    refreshes: 0,
    revoked: false,
    codes: new Set<string>(),
    issued: [] as string[],
    agent: 'agent-a',
    seen: [] as string[],
    expireAccess: () => {
      access = `expired-${randomUUID()}`;
    },
  } as Fake;
  const issue = () => {
    access = `syna_agt_${randomUUID()}`;
    const refresh = `syna_rft_${randomUUID()}`;
    refreshTokens.set(refresh, false);
    fake.issued.push(access, refresh);
    return {
      access_token: access,
      refresh_token: refresh,
      agent_id: fake.agent,
      server_id: 'server-a',
      slug: 'bot',
      name: 'Bot',
    };
  };
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      fake.seen.push(`${req.headers.authorization ?? ''} ${raw}`);
      const send = (status: number, body: unknown, delay = 0) =>
        setTimeout(() => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(typeof body === 'string' ? body : JSON.stringify(body));
        }, delay);
      if (req.url === '/agent/synalogue-skill.md') return send(200, SKILL);
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/api/v1/agent-sessions/exchange') {
        fake.exchanges++;
        if (!fake.codes.delete(body.enrollment_code)) return send(401, { error: 'no' });
        fake.revoked = false;
        return send(200, issue());
      }
      if (req.url === '/api/v1/agent-sessions/refresh') {
        fake.refreshes++;
        const rotated = refreshTokens.get(body.refresh_token);
        if (rotated === undefined || fake.revoked) return send(401, { error: 'no' });
        if (rotated) {
          fake.revoked = true;
          return send(401, { error: 'reuse' });
        }
        refreshTokens.set(body.refresh_token, true);
        return send(200, issue(), 200);
      }
      if (req.url === '/mcp') {
        if (fake.revoked || req.headers.authorization !== `Bearer ${access}`)
          return send(401, { error: 'no' });
        return send(200, { jsonrpc: '2.0', id: body.id, result: { ok: true } });
      }
      return send(404, { error: 'missing' });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  fake.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fake.close = () =>
    new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
  return fake;
}

function cli(home: string, args: string[], input = '') {
  return new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH!, HOME: home },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, out, err });
    });
    child.stdin.end(input);
  });
}

function adapter(env: Record<string, string>) {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [SCRIPT], {
    env: { PATH: process.env.PATH!, ...env },
  });
  let buf = '';
  let id = 0;
  const waiting = new Map<number, (v: Record<string, unknown>) => void>();
  child.stdout.on('data', (c) => {
    buf += c;
    let at: number;
    while ((at = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, at));
      buf = buf.slice(at + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  return {
    call: () =>
      new Promise<Record<string, unknown>>((done) => {
        waiting.set(++id, done);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\n');
      }),
    stop: () => child.kill(),
  };
}

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const mode = (path: string) => statSync(path).mode & 0o777;
const backups = (path: string) =>
  readdirSync(dirname(path)).filter((f) => f.includes('.bak-synalogue-'));
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

let fake: Fake;
let home: string;
let opencode: string;
let antigravity: string;
let tokenFile: string;

test.beforeEach(async () => {
  fake = await fakeServer();
  home = mkdtempSync(join(tmpdir(), 'syna-connect-'));
  opencode = join(home, '.config/opencode/opencode.json');
  antigravity = join(home, '.gemini/config/mcp_config.json');
  tokenFile = join(home, '.config/synalogue-mcp/synalogue-bot.json');
});

test.afterEach(async () => {
  await fake.close();
  rmSync(home, { recursive: true, force: true });
});

const code = () => {
  const c = `syna_enr_${randomUUID().replaceAll('-', '')}`;
  fake.codes.add(c);
  return c;
};
const connect = (client: string, input: string, ...extra: string[]) =>
  cli(
    home,
    ['connect', '--url', fake.url, '--client', client, '--name', 'synalogue-bot', ...extra],
    input,
  );

test('OpenCode 연결: 기존 설정 보존·백업, 0600 토큰 파일, 토큰 비노출, 스킬 설치', async () => {
  const original = {
    model: 'x/y',
    mcp: { timeout: { startup: 1 }, servers: { other: { type: 'remote', url: 'https://o' } } },
  };
  put(opencode, JSON.stringify(original));
  const skill = join(home, '.config/opencode/skills/synalogue/SKILL.md');
  put(skill, 'my own notes\n');

  const run = await connect('opencode', `${code()}\n`, '--skill-sha256', sha(SKILL));
  expect(run.code, run.err).toBe(0);

  const config = json(opencode);
  expect(config.model).toBe('x/y');
  expect(config.mcp.timeout).toEqual({ startup: 1 });
  expect(config.mcp.servers.other).toEqual(original.mcp.servers.other);
  const entry = config.mcp.servers['synalogue-bot'];
  expect(entry).toEqual({
    type: 'local',
    command: [process.execPath, SCRIPT],
    cwd: '~',
    pool: true,
    environment: { SYNALOGUE_URL: fake.url, SYNALOGUE_TOKEN_FILE: tokenFile },
  });
  expect(backups(opencode)).toHaveLength(1);
  expect(json(join(dirname(opencode), backups(opencode)[0]))).toEqual(original);
  expect(mode(tokenFile)).toBe(0o600);
  expect(json(tokenFile).refresh_token).toBe(fake.issued[1]);
  expect(run.out + run.err + readFileSync(opencode, 'utf8')).not.toMatch(/syna_(agt|rft|enr)_/);
  expect(readFileSync(skill, 'utf8')).toBe(SKILL);
  const kept = readdirSync(dirname(skill)).filter((f) => f.startsWith('SKILL.md.bak-'));
  expect(kept).toHaveLength(1);
});

test('스킬 해시가 다르면 코드를 소비하기 전에 중단한다', async () => {
  const run = await connect('opencode', `${code()}\n`, '--skill-sha256', 'a'.repeat(64));
  expect(run.code).not.toBe(0);
  expect(fake.exchanges).toBe(0);
  expect(existsSync(opencode)).toBe(false);
  expect(existsSync(join(home, '.config/opencode/skills'))).toBe(false);
});

for (const [label, text] of [
  ['닫히지 않은 설정', '{\n  // keep me\n  "mcp": {\n}\n'],
  ['작은따옴표', "{ 'model': 'x' }"],
  ['중복 키', '{"mcp":{"servers":{}},"mcp":{"servers":{}}}'],
  ['닫히지 않은 주석', '{ /* oops }'],
  ['쉼표 두 개', '{"a":1,,}'],
  ['V1 형식', '{"mcp":{"old":{"type":"local","command":["x"]}}}'],
  [
    '남의 동일 이름 항목',
    '{"mcp":{"servers":{"synalogue-bot":{"type":"remote","url":"https://o"}}}}',
  ],
]) {
  test(`${label}: 설정을 건드리지 않고 코드도 소비하지 않는다`, async () => {
    put(opencode, text);
    const run = await connect('opencode', `${code()}\n`);
    expect(run.code).not.toBe(0);
    expect(readFileSync(opencode, 'utf8')).toBe(text);
    expect(backups(opencode)).toHaveLength(0);
    expect(fake.exchanges).toBe(0);
  });
}

test('재연결은 멱등이고, 빈 코드는 기존 토큰을 유지하며, remove는 되돌린다', async () => {
  put(opencode, '{"model":"x/y"}');
  expect((await connect('opencode', `${code()}\n`)).code).toBe(0);
  const config = json(opencode);
  config.mcp.servers['synalogue-bot'].disabled = true;
  config.mcp.servers['synalogue-bot'].environment.SYNALOGUE_AGENT_TOKEN = 'syna_agt_stale';
  writeFileSync(opencode, JSON.stringify(config));

  expect((await connect('opencode', `${code()}\n`)).code).toBe(0);
  const entry = json(opencode).mcp.servers['synalogue-bot'];
  expect(entry.disabled).toBe(true);
  expect(entry.environment.SYNALOGUE_AGENT_TOKEN).toBeUndefined();
  expect(json(tokenFile).refresh_token).toBe(fake.issued.at(-1));

  const before = { text: readFileSync(opencode, 'utf8'), count: backups(opencode).length };
  const again = await connect('opencode', '\n');
  expect(again.code, again.err).toBe(0);
  expect(fake.exchanges).toBe(2);
  expect(readFileSync(opencode, 'utf8')).toBe(before.text);
  expect(backups(opencode)).toHaveLength(before.count);

  const removed = await cli(home, ['remove', '--client', 'opencode', '--name', 'synalogue-bot']);
  expect(removed.code, removed.err).toBe(0);
  expect(json(opencode)).toEqual({ model: 'x/y', mcp: { servers: {} } });
  expect(existsSync(tokenFile)).toBe(false);
});

test('Antigravity: 빈 설정 파일과 심볼릭 링크를 유지하며 mcpServers에 쓴다', async () => {
  const real = join(home, 'dotfiles/mcp.json');
  put(real, '');
  mkdirSync(dirname(antigravity), { recursive: true });
  symlinkSync(real, antigravity);
  const run = await connect('antigravity', `${code()}\n`, '--skill-sha256', sha(SKILL));
  expect(run.code, run.err).toBe(0);
  expect(lstatSync(antigravity).isSymbolicLink()).toBe(true);
  expect(json(real).mcpServers['synalogue-bot']).toEqual({
    command: process.execPath,
    args: [SCRIPT],
    env: { SYNALOGUE_URL: fake.url, SYNALOGUE_TOKEN_FILE: tokenFile },
  });
  expect(existsSync(join(home, '.gemini/config/skills/synalogue/SKILL.md'))).toBe(true);
});

test('print 모드는 설정을 쓰지 않고 토큰 없는 조각을 출력한다', async () => {
  const run = await connect('print', `${code()}\n`);
  expect(run.code, run.err).toBe(0);
  expect(run.out).toContain(tokenFile);
  expect(run.out).toContain('mcpServers');
  expect(run.out + run.err).not.toMatch(/syna_(agt|rft|enr)_/);
  expect(existsSync(opencode)).toBe(false);
});

test('원격 http와 명령행 등록 코드는 거절한다', async () => {
  const http = await cli(
    home,
    ['connect', '--url', 'http://example.test', '--client', 'print'],
    `${code()}\n`,
  );
  expect(http.code).not.toBe(0);
  expect(http.err).toContain('https');
  const argv = await connect('print', '', '--code', code());
  expect(argv.code).not.toBe(0);
  expect(argv.err).not.toContain('syna_enr_');
  expect(fake.exchanges).toBe(0);
});

async function seed() {
  expect((await connect('print', `${code()}\n`)).code).toBe(0);
  return { SYNALOGUE_URL: fake.url, SYNALOGUE_TOKEN_FILE: tokenFile };
}

test('동시에 만료를 만난 여러 프로세스가 토큰 파일을 공유해도 세션이 회수되지 않는다', async () => {
  const env = await seed();
  const procs = Array.from({ length: 5 }, () => adapter(env));
  try {
    await Promise.all(procs.map((p) => p.call()));
    fake.expireAccess();
    const replies = await Promise.all(procs.map((p) => p.call()));
    expect(replies.filter((r) => r.error)).toEqual([]);
    expect(fake.revoked).toBe(false);
    expect(fake.refreshes).toBe(1);
    expect(mode(tokenFile)).toBe(0o600);
    expect(readdirSync(dirname(tokenFile))).toEqual(['synalogue-bot.json']);
  } finally {
    procs.forEach((p) => p.stop());
  }
});

test('다른 프로세스가 회전한 뒤에도 오래된 프로세스는 디스크 토큰을 사용한다', async () => {
  const env = await seed();
  const a = adapter(env);
  const b = adapter(env);
  try {
    await a.call();
    await b.call();
    for (let round = 0; round < 2; round++) {
      fake.expireAccess();
      expect((await a.call()).error).toBeUndefined();
    }
    expect((await b.call()).error).toBeUndefined();
    expect(fake.revoked).toBe(false);
    expect(fake.refreshes).toBe(2);
  } finally {
    a.stop();
    b.stop();
  }
});

test('설정에 남은 오래된 환경변수 토큰보다 토큰 파일이 우선한다', async () => {
  const env = await seed();
  const stale = json(tokenFile);
  const first = adapter(env);
  fake.expireAccess();
  expect((await first.call()).error).toBeUndefined();
  first.stop();
  const second = adapter({
    ...env,
    SYNALOGUE_AGENT_TOKEN: stale.access_token,
    SYNALOGUE_AGENT_REFRESH_TOKEN: stale.refresh_token,
  });
  try {
    expect((await second.call()).error).toBeUndefined();
    expect(fake.revoked).toBe(false);
  } finally {
    second.stop();
  }
});

test('죽은 프로세스의 잠금 파일은 회수한다', async () => {
  const env = await seed();
  writeFileSync(`${tokenFile}.lock`, `999999999 ${(await import('node:os')).hostname()} x`);
  const a = adapter(env);
  try {
    fake.expireAccess();
    expect((await a.call()).error).toBeUndefined();
    expect(existsSync(`${tokenFile}.lock`)).toBe(false);
  } finally {
    a.stop();
  }
});

test('다른 서버의 토큰 파일은 쓰지도 덮어쓰지도 않고, 그 서버로 토큰을 보내지 않는다', async () => {
  const env = await seed();
  const saved = readFileSync(tokenFile, 'utf8');
  const other = await fakeServer();
  const a = adapter({
    ...env,
    SYNALOGUE_URL: other.url,
    SYNALOGUE_ENROLLMENT_CODE: 'syna_enr_unused',
  });
  try {
    const reply = await a.call();
    expect(JSON.stringify(reply.error)).toContain('다른 서버');
    expect(other.seen.join('\n')).not.toMatch(/syna_/);
    expect(readFileSync(tokenFile, 'utf8')).toBe(saved);
  } finally {
    a.stop();
    await other.close();
  }
});

test('실행 중 토큰 파일이 다른 서버 것으로 바뀌면 그 토큰을 가져오지 않는다', async () => {
  const env = await seed();
  const a = adapter(env);
  try {
    expect((await a.call()).error).toBeUndefined();
    const foreign = JSON.stringify({
      url: 'https://elsewhere.example',
      access_token: 'syna_agt_foreign',
      refresh_token: 'syna_rft_foreign',
    });
    writeFileSync(tokenFile, foreign);
    fake.expireAccess();
    expect((await a.call()).error).toBeDefined();
    expect(fake.seen.join('\n')).not.toContain('foreign');
    expect(readFileSync(tokenFile, 'utf8')).toBe(foreign);
  } finally {
    a.stop();
  }
});

test('url이 없는 이전 버전 토큰 파일은 그대로 쓰고, 갱신 때 대상을 채운다', async () => {
  const env = await seed();
  const { access_token, refresh_token } = json(tokenFile);
  writeFileSync(tokenFile, JSON.stringify({ access_token, refresh_token }));
  const a = adapter(env);
  try {
    fake.expireAccess();
    expect((await a.call()).error).toBeUndefined();
    expect(json(tokenFile)).toMatchObject({
      url: fake.url,
      agent_id: 'agent-a',
      server_id: 'server-a',
    });
  } finally {
    a.stop();
  }
});

test('다른 서버의 같은 이름 연결은 --replace 없이는 덮어쓰지 않고 코드도 소비하지 않는다', async () => {
  put(opencode, '{}');
  expect((await connect('opencode', `${code()}\n`)).code).toBe(0);
  const saved = readFileSync(tokenFile, 'utf8');
  expect(json(tokenFile)).toMatchObject({ agent_id: 'agent-a', server_id: 'server-a' });
  const config = readFileSync(opencode, 'utf8');
  const other = await fakeServer();
  const elsewhere = async (...extra: string[]) => {
    const c = `syna_enr_${randomUUID().replaceAll('-', '')}`;
    other.codes.add(c);
    return cli(
      home,
      ['connect', '--url', other.url, '--client', 'opencode', '--name', 'synalogue-bot', ...extra],
      `${c}\n`,
    );
  };
  try {
    const refused = await elsewhere();
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('--replace');
    expect(other.exchanges).toBe(0);
    expect(readFileSync(tokenFile, 'utf8')).toBe(saved);
    expect(readFileSync(opencode, 'utf8')).toBe(config);

    // The config entry alone is enough to protect a connection whose token file is gone.
    rmSync(tokenFile);
    expect((await elsewhere()).code).not.toBe(0);
    expect(other.exchanges).toBe(0);

    const replaced = await elsewhere('--replace');
    expect(replaced.code, replaced.err).toBe(0);
    expect(json(tokenFile).url).toBe(other.url);
  } finally {
    await other.close();
  }
});

test('같은 서버라도 다른 에이전트의 토큰 파일은 --replace 없이는 덮어쓰지 않는다', async () => {
  expect((await connect('print', `${code()}\n`)).code).toBe(0);
  const saved = readFileSync(tokenFile, 'utf8');

  // The web command names the agent, so this is refused before the code is spent.
  fake.agent = 'agent-b';
  const early = await connect('print', `${code()}\n`, '--agent', 'agent-b');
  expect(early.code).not.toBe(0);
  expect(early.err).toContain('--replace');
  expect(fake.exchanges).toBe(1);

  // Without it, the mismatch is only known after the exchange; nothing is written.
  const late = await connect('print', `${code()}\n`);
  expect(late.code).not.toBe(0);
  expect(late.err).toContain('--replace');
  expect(readFileSync(tokenFile, 'utf8')).toBe(saved);

  const replaced = await connect('print', `${code()}\n`, '--agent', 'agent-b', '--replace');
  expect(replaced.code, replaced.err).toBe(0);
  expect(json(tokenFile).agent_id).toBe('agent-b');
});

// OpenCode의 정상 형식인 JSONC: 주석과 후행 쉼표를 읽고, 서버 항목만 고친다.
const JSONC = `// 내 OpenCode 설정
{
  "$schema": "https://opencode.ai/config.json", // 스키마
  /* 모델 */
  "model": "x/y",
  "mcp": {
    "servers": {
      // 다른 서버는 그대로
      "other": { "type": "remote", "url": "https://o/a//b}", }, // 끝 주석
    },
  },
}
`;
/** 테스트의 기대값 확인용: 문자열 밖의 주석과 후행 쉼표를 걷어낸다. */
const jsonc = (path: string) =>
  JSON.parse(
    readFileSync(path, 'utf8')
      .replace(/^\uFEFF/, '')
      .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, str) => str ?? '')
      .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, str) => str ?? ''),
  );
const remove = () => cli(home, ['remove', '--client', 'opencode', '--name', 'synalogue-bot']);

for (const [label, text] of [
  ['주석·후행 쉼표', JSONC],
  ['CRLF', JSONC.replaceAll('\n', '\r\n')],
  ['BOM·탭', `\uFEFF${JSONC.replaceAll('  ', '\t')}`],
  ['빈 servers', '{\n  // a\n  "mcp": {\n    "servers": {}\n  }\n}\n'],
  ['후행 쉼표 없음', '{\n  "mcp": {\n    "servers": {\n      "other": {} // c\n    }\n  }\n}\n'],
  ['한 줄', '{"mcp":{"servers":{"other":{}}}} // c\n'],
]) {
  test(`OpenCode JSONC(${label}): 원문을 보존하며 연결하고, remove는 원문으로 되돌린다`, async () => {
    const path = `${opencode}c`;
    put(path, text);
    const before = jsonc(path);
    const run = await connect('opencode', `${code()}\n`);
    expect(run.code, run.err).toBe(0);
    const after = readFileSync(path, 'utf8');
    const config = jsonc(path);
    expect(config.mcp.servers['synalogue-bot'].command).toEqual([process.execPath, SCRIPT]);
    delete config.mcp.servers['synalogue-bot'];
    expect(config).toEqual(before);
    for (const comment of text.match(/\/\/ [^\r\n]*|\/\*.*?\*\//g) ?? [])
      expect(after).toContain(comment);
    if (text.includes('\r\n')) expect(after.replaceAll('\r\n', '')).not.toContain('\n');
    expect(backups(path)).toHaveLength(1);
    expect(readFileSync(join(dirname(path), backups(path)[0]), 'utf8')).toBe(text);
    expect(existsSync(opencode)).toBe(false);

    const removed = await remove();
    expect(removed.code, removed.err).toBe(0);
    if (label !== '한 줄') expect(readFileSync(path, 'utf8')).toBe(text);
    expect(jsonc(path)).toEqual(before);
  });
}

for (const [label, text] of [
  ['mcp 없음', '{\n  // a\n  "model": "x/y",\n}\n'],
  ['빈 객체', '{\n  // 아직 비어 있음\n}\n'],
  ['주석만', '// 비어 있는 설정\n'],
  ['servers 없음', '{ "mcp": { "timeout": { "startup": 1 } } }'],
]) {
  test(`OpenCode JSONC(${label}): mcp.servers를 만들어 넣는다`, async () => {
    put(opencode, text);
    const run = await connect('opencode', `${code()}\n`);
    expect(run.code, run.err).toBe(0);
    expect(jsonc(opencode).mcp.servers['synalogue-bot'].type).toBe('local');
    for (const comment of text.match(/\/\/ [^\n]*/g) ?? [])
      expect(readFileSync(opencode, 'utf8')).toContain(comment);
    expect((await remove()).code).toBe(0);
    expect(jsonc(opencode).mcp.servers).toEqual({});
  });
}

test('JSONC 재연결은 우리 항목만 바꾼다', async () => {
  put(opencode, JSONC);
  expect((await connect('opencode', `${code()}\n`)).code).toBe(0);
  writeFileSync(opencode, readFileSync(opencode, 'utf8').replace('"pool": true', '"pool": false'));
  const run = await connect('opencode', `${code()}\n`);
  expect(run.code, run.err).toBe(0);
  expect(jsonc(opencode).mcp.servers['synalogue-bot'].pool).toBe(true);
  expect(readFileSync(opencode, 'utf8')).toContain('// 다른 서버는 그대로');
  expect((await remove()).code).toBe(0);
  expect(readFileSync(opencode, 'utf8')).toBe(JSONC);
});

for (const [client, has, hasNot] of [
  ['opencode', ['"servers"', '"type": "local"', '"command": [', '"environment"'], 'mcpServers'],
  ['antigravity', ['"mcpServers"', '"args"', '"env"'], '"environment"'],
] as const) {
  test(`${client}: 설정을 못 고치면 그 클라이언트 형식과 다음 할 일을 보여 준다`, async () => {
    put(client === 'opencode' ? opencode : antigravity, '{\n  "a": \n');
    const run = await connect(client, `${code()}\n`);
    expect(run.code).not.toBe(0);
    for (const part of has) expect(run.err).toContain(part);
    expect(run.err).not.toContain(hasNot);
    expect(run.err).toContain('3번째 줄');
    expect(run.err).toContain('등록 코드는 사용되지 않았습니다');
    expect(run.err).toContain('--client print');
    expect(fake.exchanges).toBe(0);
  });
}
