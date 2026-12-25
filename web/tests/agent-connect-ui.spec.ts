import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const HEADERS = { 'X-SynaLogue': '1' };

async function start(page: Page) {
  const username = `conn${randomUUID().slice(0, 8)}`;
  const post = async (path: string, data: object) => {
    const res = await page.request.post(`${BASE}/api/v1/${path}`, { headers: HEADERS, data });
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
}

async function fits(page: Page, dialog: Locator) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
}

test('팝업 4단계: 복사한 명령이 실제로 연결하고 선택한 기한이 표시된다', async ({
  page,
  context,
}, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await start(page);

  // The agent screen itself has only the button.
  const open = page.getByRole('button', { name: '에이전트 연결', exact: true });
  await expect(open).toBeVisible();
  await expect(page.getByLabel('에이전트 이름')).toHaveCount(0);
  await expect(page.getByText(`${BASE}/mcp`)).toHaveCount(0);

  await open.click();
  const dialog = page.getByRole('dialog', { name: '에이전트 연결' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();

  await open.click();
  await dialog.getByLabel('에이전트 이름').fill('원라인 봇');
  await dialog.getByLabel('멘션 슬러그 (@)').fill('oneline');
  await expect(dialog.getByRole('checkbox', { name: '지정 문서 편집·제안' })).toBeChecked();
  for (const other of ['채널 읽기', '메시지 작성', '1:1 작업 인계'])
    await expect(dialog.getByRole('checkbox', { name: other })).not.toBeChecked();
  await dialog.getByRole('button', { name: '다음' }).click();

  await expect(dialog.getByRole('heading', { name: '연결 방법' })).toBeFocused();
  await expect(dialog.getByRole('radio', { name: /연결 명령/ })).toBeChecked();
  await expect(dialog.getByLabel('사용 기한')).toHaveValue('30');
  await dialog.getByLabel('사용 기한').selectOption('0');
  await expect(dialog.getByText('직접 끊기 전까지 유효합니다.')).toBeVisible();
  await dialog.getByLabel('사용 기한').selectOption('365');
  await dialog.getByRole('button', { name: '연결 코드 발급' }).click();

  const code = (
    await dialog.getByRole('region', { name: '일회용 에이전트 등록 코드' }).locator('code').innerText()
  ).trim();
  await expect(dialog.getByLabel('연결 명령', { exact: true })).toContainText('$(command -v sha256sum || echo shasum -a 256) -c -');
  await dialog.getByRole('button', { name: '연결 명령 복사' }).click();
  const command = await page.evaluate(() => navigator.clipboard.readText());
  expect(command).toMatch(/--name synalogue-oneline-[0-9a-f]{8} --agent [0-9a-f-]{36} /);
  const name = /--name (\S+)/.exec(command)![1];
  expect(command).not.toContain('syna_enr_');

  for (const [label, width, height] of [
    ['desktop', 1280, 900],
    ['mobile', 360, 740],
  ] as const) {
    await page.setViewportSize({ width, height });
    await fits(page, dialog);
    await page.screenshot({ path: info.outputPath(`${label}.png`) });
  }

  // Served files are byte-identical to the repository, and the shown hash matches.
  for (const [url, file] of [
    ['/agent/synalogue-mcp.mjs', '../tools/synalogue-mcp/index.mjs'],
    ['/agent/synalogue-skill.md', '../tools/synalogue-mcp/skills/synalogue/SKILL.md'],
  ]) {
    const res = await page.request.get(`${BASE}${url}`);
    expect(res.ok()).toBe(true);
    expect(await res.text()).toBe(readFileSync(resolve(process.cwd(), file), 'utf8'));
  }
  await dialog.getByText('MCP 주소와 내려받기').click();
  await expect(dialog.getByText(`${BASE}/mcp`)).toBeVisible();
  await expect(dialog.getByText(/연결 도구 SHA-256: [0-9a-f]{64}/)).toBeVisible();
  await fits(page, dialog);

  await dialog.getByRole('button', { name: '연결 확인' }).click();
  await expect(dialog.getByRole('status')).toContainText('아직 연결되지 않았습니다');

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
    expect(output).toContain('사용 기한:');
    const config = JSON.parse(readFileSync(join(home, '.config/opencode/opencode.json'), 'utf8'));
    expect(config.mcp.servers[name].type).toBe('local');
    const tokenFile = join(home, `.config/synalogue-mcp/${name}.json`);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    statSync(join(home, '.config/opencode/skills/synalogue/SKILL.md'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  await expect(dialog.getByRole('status')).toContainText('연결됨', { timeout: 10_000 });
  await expect(dialog.getByRole('status')).toContainText('만료');
  await dialog.getByRole('button', { name: '닫기', exact: true }).click();
  await expect(page.getByText(/연결: \d{4}년 .* 만료/)).toBeVisible();

  // Connecting again warns first, and cancelling keeps the connection.
  await page.getByRole('button', { name: '다시 연결' }).click();
  await dialog.getByRole('button', { name: '다음' }).click();
  await dialog.getByRole('button', { name: '연결 코드 발급' }).click();
  const confirm = page.getByRole('alertdialog', { name: '다시 연결' });
  await confirm.getByRole('button', { name: '취소' }).click();
  await expect(dialog.getByRole('heading', { name: '연결 방법' })).toBeVisible();

  // Browser login is the secondary route.
  await dialog.getByRole('radio', { name: /브라우저 로그인/ }).check();
  await dialog.getByRole('button', { name: '다음' }).click();
  await expect(dialog.getByRole('button', { name: 'MCP 주소 복사' })).toBeVisible();
  await expect(dialog.getByText('외부 에이전트 MCP 접근 승인')).toBeVisible();
  await expect(dialog.getByText(/승인하면 지금 연결은 끊깁니다/)).toBeVisible();
});

test('OAuth 승인 화면에서 사용 기한을 고른다', async ({ page }) => {
  await start(page);
  const srv = (await (
    await page.request.get(`${BASE}/api/v1/servers`, { headers: HEADERS })
  ).json()) as Array<{ id: string }>;
  const made = await page.request.post(`${BASE}/api/v1/servers/${srv[0].id}/agents`, {
    headers: HEADERS,
    data: { name: '승인 봇', slug: 'consent_bot' },
  });
  expect(made.ok()).toBe(true);
  await page.goto(
    `${BASE}/oauth/authorize?client_id=x&redirect_uri=${encodeURIComponent(
      'http://127.0.0.1:43999/callback',
    )}&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`,
  );
  await expect(page.getByLabel('사용 기한')).toHaveValue('30');
  await expect(page.getByText(/이 에이전트의 기존 연결은 끊깁니다/)).toBeVisible();
  await page.getByLabel('사용 기한').selectOption('0');
  await expect(page.getByText('직접 끊기 전까지 유효합니다.')).toBeVisible();
  await page.setViewportSize({ width: 360, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});
