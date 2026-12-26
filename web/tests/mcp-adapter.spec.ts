import { spawn } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, request, test } from '@playwright/test';

const ORIGIN = 'http://127.0.0.1:39743';
const BASE_URL = `${ORIGIN}/api/v1/`;
const HEADERS = { 'X-SynaLogue': '1' };

function sendJsonRpcOverStdio(
  scriptPath: string,
  env: Record<string, string>,
  requests: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses: Array<Record<string, unknown>> = [];
    let buf = '';
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new Error(`synalogue-mcp stdio timeout. stderr=${stderr}`));
    }, 15_000);

    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          responses.push(JSON.parse(line) as Record<string, unknown>);
          if (responses.length >= requests.length) {
            clearTimeout(timer);
            child.stdin.end();
            child.kill();
            resolvePromise(responses);
          }
        }
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n');
    }
  });
}

test('synalogue-mcp stdio adapter exchanges enrollment code, persists 0600 token file, and proxies MCP tools', async () => {
  const ctx = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: HEADERS });
  const tmp = mkdtempSync(join(tmpdir(), 'synalogue-mcp-test-'));
  const tokenFile = join(tmp, 'agent-token.json');
  const adapterPath = resolve(process.cwd(), '../tools/synalogue-mcp/index.mjs');

  try {
    const username = `mcp${randomUUID().slice(0, 8)}`;
    const su = await ctx.post('signup', {
      data: {
        email: `${username}@example.test`,
        username,
        display_name: 'MCP 테스터',
        password: 'test-pass-long-password',
        invite: 'dev-only',
      },
    });
    expect(su.ok(), await su.text()).toBe(true);

    const srv = (await (
      await ctx.post('servers', { data: { name: 'MCP 어댑터 테스트 서버' } })
    ).json()) as { id: string };

    const created = (await (
      await ctx.post(`servers/${srv.id}/agents`, {
        data: {
          name: 'Stdio 에이전트',
          slug: 'stdio_agent',
          role: 'developer',
          scopes: ['chat:read', 'chat:write', 'handoff'],
        },
      })
    ).json()) as { enrollment_code: string };

    const replies = await sendJsonRpcOverStdio(
      adapterPath,
      {
        SYNALOGUE_URL: ORIGIN,
        SYNALOGUE_ENROLLMENT_CODE: created.enrollment_code,
        SYNALOGUE_ORIGIN_LABEL: 'stdio-test-host',
        SYNALOGUE_TOKEN_FILE: tokenFile,
      },
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'list_channels', arguments: {} },
        },
      ],
    );

    expect(replies.length).toBe(3);
    const byId = new Map(replies.map((r) => [r.id, r]));
    expect(byId.get(1)?.error).toBeUndefined();
    const tools = (
      (byId.get(2)?.result as { tools?: Array<{ name: string }> })?.tools ?? []
    ).map((t) => t.name);
    expect(tools).toContain('poll_queue');
    expect(tools).toContain('list_channels');
    expect((byId.get(3)?.result as { isError?: boolean })?.isError).not.toBe(true);

    // Verify token file was persisted with mode 0600
    const mode = statSync(tokenFile).mode & 0o777;
    expect(mode).toBe(0o600);
    const saved = JSON.parse(readFileSync(tokenFile, 'utf8')) as {
      access_token?: string;
      refresh_token?: string;
    };
    expect(saved.access_token?.startsWith('syna_agt_')).toBe(true);
    expect(saved.refresh_token?.startsWith('syna_rft_')).toBe(true);
  } finally {
    await ctx.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('실서버: 토큰 파일을 공유한 여러 어댑터가 동시에 갱신해도 세션이 회수되지 않는다', async () => {
  const ctx = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: HEADERS });
  const tmp = mkdtempSync(join(tmpdir(), 'synalogue-mcp-race-'));
  const tokenFile = join(tmp, 'agent-token.json');
  const adapterPath = resolve(process.cwd(), '../tools/synalogue-mcp/index.mjs');
  try {
    const username = `race${randomUUID().slice(0, 8)}`;
    const su = await ctx.post('signup', {
      data: {
        email: `${username}@example.test`,
        username,
        display_name: '경쟁 테스터',
        password: 'test-pass-long-password',
        invite: 'dev-only',
      },
    });
    expect(su.ok(), await su.text()).toBe(true);
    const srv = (await (await ctx.post('servers', { data: { name: '경쟁 테스트' } })).json()) as {
      id: string;
    };
    const created = (await (
      await ctx.post(`servers/${srv.id}/agents`, {
        data: { name: '경쟁 봇', slug: 'race_bot', scopes: ['chat:read'] },
      })
    ).json()) as { enrollment_code: string };
    const ex = await ctx.post('agent-sessions/exchange', {
      data: { enrollment_code: created.enrollment_code },
    });
    const tokens = (await ex.json()) as { access_token: string; refresh_token: string };
    const env = { SYNALOGUE_URL: ORIGIN, SYNALOGUE_TOKEN_FILE: tokenFile };
    const call = [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }];

    for (let round = 0; round < 3; round++) {
      // Keep the current refresh token but force every process into a 401.
      const current = round === 0 ? tokens : JSON.parse(readFileSync(tokenFile, 'utf8'));
      writeFileSync(
        tokenFile,
        JSON.stringify({ access_token: 'syna_agt_expired', refresh_token: current.refresh_token }),
        { mode: 0o600 },
      );
      const replies = await Promise.all(
        Array.from({ length: 6 }, () => sendJsonRpcOverStdio(adapterPath, env, call)),
      );
      expect(replies.flat().filter((r) => r.error)).toEqual([]);
    }
  } finally {
    await ctx.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('실서버: upload_file은 지정한 작업 폴더 안의 .md만 읽는다', async () => {
  const ctx = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: HEADERS });
  const tmp = mkdtempSync(join(tmpdir(), 'synalogue-mcp-files-'));
  const work = join(tmp, 'work');
  const tokenFile = join(tmp, 'agent-token.json');
  const adapterPath = resolve(process.cwd(), '../tools/synalogue-mcp/index.mjs');
  try {
    mkdirSync(work);
    writeFileSync(join(work, 'ok.md'), '# 보고\n');
    writeFileSync(join(work, 'binary.md'), Buffer.from([0x23, 0xff, 0xfe]));
    writeFileSync(join(work, 'nul.md'), Buffer.from('a\0b'));
    writeFileSync(join(work, 'key.txt'), 'secret');
    writeFileSync(join(tmp, 'outside.md'), 'outside');
    symlinkSync(join(tmp, 'outside.md'), join(work, 'link.md'));
    symlinkSync(tmp, join(work, 'up'));
    symlinkSync(join(work, 'key.txt'), join(work, 'renamed.md'));
    linkSync(join(tmp, 'outside.md'), join(work, 'hard.md'));

    const username = `files${randomUUID().slice(0, 8)}`;
    const su = await ctx.post('signup', {
      data: {
        email: `${username}@example.test`,
        username,
        display_name: '파일 테스터',
        password: 'test-pass-long-password',
        invite: 'dev-only',
      },
    });
    expect(su.ok(), await su.text()).toBe(true);
    const srv = (await (await ctx.post('servers', { data: { name: '파일 테스트' } })).json()) as {
      id: string;
    };
    const seeded = (await (
      await ctx.post('notes', { data: { title: 'seed', body: 'seed' } })
    ).json()) as { id: string };
    const moved = await ctx.post(`catalog/notes/${seeded.id}/move`, {
      data: { vault_path: '자료/seed.md' },
    });
    expect(moved.ok(), await moved.text()).toBe(true);
    const created = (await (
      await ctx.post(`servers/${srv.id}/agents`, {
        data: {
          name: '파일 봇',
          slug: 'file_bot',
          scopes: ['files:read', 'files:write'],
          allowed_folders: ['자료'],
        },
      })
    ).json()) as { enrollment_code: string };
    const env = {
      SYNALOGUE_URL: ORIGIN,
      SYNALOGUE_ENROLLMENT_CODE: created.enrollment_code,
      SYNALOGUE_TOKEN_FILE: tokenFile,
      SYNALOGUE_WORK_DIR: work,
    };
    const upload = (id: number, args: Record<string, unknown>) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'upload_file', arguments: args },
    });
    type Result = { isError?: boolean; content?: Array<{ text: string }> };

    const rejected = [
      '../outside.md',
      join(tmp, 'outside.md'),
      'link.md',
      'up/outside.md',
      'renamed.md',
      'hard.md',
      'binary.md',
      'nul.md',
      'key.txt',
      tokenFile,
      'missing.md',
    ];
    const first = await sendJsonRpcOverStdio(adapterPath, env, [
      upload(1, { path: 'ok.md', folder: '자료' }),
    ]);
    expect((first[0].result as Result).isError).toBe(false);
    const replies = await sendJsonRpcOverStdio(
      adapterPath,
      env,
      rejected.map((path, i) => upload(i + 1, { path })),
    );
    for (const reply of replies) {
      const result = reply.result as Result;
      expect(result.isError, rejected[Number(reply.id) - 1]).toBe(true);
    }
    for (const dir of ['', tmpdir() === '/' ? '' : '/']) {
      const [reply] = await sendJsonRpcOverStdio(
        adapterPath,
        { ...env, SYNALOGUE_WORK_DIR: dir },
        [upload(1, { path: join(work, 'ok.md') })],
      );
      expect((reply.result as Result).isError, `work dir "${dir}"`).toBe(true);
    }
    const [list] = await sendJsonRpcOverStdio(adapterPath, env, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_files', arguments: {} } },
    ]);
    const files = (list.result as { structuredContent: { files: unknown[] } }).structuredContent;
    expect(files.files).toHaveLength(2);
  } finally {
    await ctx.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('에이전트 편집에서 소유자가 문서함 폴더를 고른다', async ({ page }) => {
  const id = randomUUID().slice(0, 8);
  const post = (path: string, data: unknown) =>
    page.request.post(`${BASE_URL}${path}`, { headers: HEADERS, data });
  await post('signup', {
    email: `pick${id}@example.test`,
    username: `pick${id}`,
    display_name: '폴더 선택',
    password: 'test-pass-long-password',
    invite: 'dev-only',
  });
  const note = (await (await post('notes', { title: 'a', body: 'a' })).json()) as { id: string };
  await post(`catalog/notes/${note.id}/move`, { vault_path: '기획/a.md' });
  const srv = (await (await post('servers', { name: '폴더 서버' })).json()) as { id: string };
  await post(`servers/${srv.id}/agents`, {
    name: '폴더 봇',
    slug: 'folder_bot',
    scopes: ['files:read'],
  });
  const agents = async () =>
    (await (await page.request.get(`${BASE_URL}servers/${srv.id}/agents`)).json()) as Array<{
      allowed_folders: string[];
    }>;
  await page.goto(`${ORIGIN}/#에이전트`);
  await page.getByRole('button', { name: '편집', exact: true }).click();
  await page.getByRole('group', { name: '에이전트가 작업할 문서함 폴더' }).getByLabel('기획').check();
  await page.getByRole('button', { name: '저장', exact: true }).last().click();
  await expect.poll(async () => (await agents())[0].allowed_folders).toEqual(['기획']);
});
