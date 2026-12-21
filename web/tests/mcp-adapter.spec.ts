import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
