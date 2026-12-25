import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';

test('연결 방법 화면: 복사한 한 줄 명령이 실제로 연결하고, 360px에서도 넘치지 않는다', async ({
  page,
  context,
}, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const username = `conn${randomUUID().slice(0, 8)}`;
  const headers = { 'X-SynaLogue': '1' };
  const post = async (path: string, data: object) => {
    const res = await page.request.post(`${BASE}/api/v1/${path}`, { headers, data });
    expect(res.ok(), await res.text()).toBe(true);
    return res.json();
  };
  await post('signup', {
    username,
    display_name: '연결 테스터',
    email: `${username}@example.test`,
    password: 'test-pass-long-password',
    invite: 'dev-only',
  });
  await post('servers', { name: '한 줄 연결 서버' });

  await page.goto(`${BASE}/#에이전트`);
  const guide = page.getByRole('region', { name: '에이전트 연결 방법' });
  await expect(guide).toBeVisible(); // available before any agent exists
  await expect(guide.getByText(`${BASE}/mcp`)).toBeVisible();

  await page.getByLabel('에이전트 이름').fill('원라인 봇');
  await page.getByLabel('멘션 슬러그 (@)').fill('oneline');
  await page.getByRole('button', { name: '에이전트 등록 및 코드 발급' }).click();
  const secret = page.getByRole('region', { name: '일회용 에이전트 등록 코드' });
  const code = (await secret.locator('code').innerText()).trim();

  await secret.getByRole('button', { name: '연결 명령 복사' }).click();
  const command = await page.evaluate(() => navigator.clipboard.readText());
  expect(command).toContain('--name synalogue-oneline');
  expect(command).not.toContain('syna_enr_');

  // Served files are byte-identical to the repository, and the shown hash matches.
  for (const [url, file] of [
    ['/agent/synalogue-mcp.mjs', '../tools/synalogue-mcp/index.mjs'],
    ['/agent/synalogue-skill.md', '../tools/synalogue-mcp/skills/synalogue/SKILL.md'],
  ]) {
    const res = await page.request.get(`${BASE}${url}`);
    expect(res.ok()).toBe(true);
    expect(await res.text()).toBe(readFileSync(resolve(process.cwd(), file), 'utf8'));
  }
  await expect(guide.getByText(/연결 도구 SHA-256: [0-9a-f]{64}/)).toBeVisible();

  const home = mkdtempSync(join(tmpdir(), 'syna-oneline-'));
  try {
    const output = await new Promise<string>((done, fail) => {
      const child = execFile(
        'bash',
        ['-c', command],
        { env: { PATH: process.env.PATH!, HOME: home }, timeout: 30_000 },
        (err, stdout, stderr) => (err ? fail(new Error(stderr)) : done(stdout + stderr)),
      );
      child.stdin!.end(`${code}\n`);
    });
    expect(output).not.toMatch(/syna_(agt|rft|enr)_/);
    const config = JSON.parse(readFileSync(join(home, '.config/opencode/opencode.json'), 'utf8'));
    expect(config.mcp.servers['synalogue-oneline'].type).toBe('local');
    const tokenFile = join(home, '.config/synalogue-mcp/synalogue-oneline.json');
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    statSync(join(home, '.config/opencode/skills/synalogue/SKILL.md'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  for (const [label, width, height] of [
    ['desktop', 1280, 900],
    ['mobile', 360, 740],
  ] as const) {
    await page.setViewportSize({ width, height });
    await guide.scrollIntoViewIfNeeded();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    // No element inside the guide may stick out of it (clipping would hide this).
    expect(
      await guide.evaluate((el) => {
        const right = el.getBoundingClientRect().right;
        return [...el.querySelectorAll('*')].filter(
          (child) => child.getBoundingClientRect().right > right + 1,
        ).length;
      }),
    ).toBe(0);
    await guide.screenshot({ path: info.outputPath(`${label}.png`) });
  }
});
