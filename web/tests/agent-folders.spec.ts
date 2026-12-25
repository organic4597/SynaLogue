import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };

async function post(ctx: APIRequestContext, path: string, data: object) {
  const res = await ctx.post(`${API}/${path}`, { headers: HEADERS, data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

test('내 에이전트에 문서 폴더를 허용한다', async ({ page }) => {
  const username = `fold${randomUUID().slice(0, 8)}`;
  await post(page.request, 'signup', {
    username,
    display_name: `폴더 ${username}`,
    email: `${username}@example.test`,
    password: 'test-pass-long-password',
    invite: 'dev-only',
  });
  const note = await post(page.request, 'notes', {
    title: '점검',
    body: '내용',
  });
  await post(page.request, `catalog/notes/${note.id}/move`, {
    vault_path: '프로젝트/보고/점검.md',
  });
  const server = await post(page.request, 'servers', { name: '폴더 권한' });
  await post(page.request, `servers/${server.id}/agents`, {
    name: '보고 담당',
    slug: 'reporter',
  });

  await page.goto(`${BASE}/#서버/${server.id}`);
  await page.getByRole('button', { name: '서버 설정', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '서버 설정' });
  await dialog.getByRole('tab', { name: '에이전트' }).click();
  await dialog.getByRole('button', { name: '편집' }).click();
  await dialog.getByRole('checkbox', { name: '프로젝트/보고' }).check();
  await dialog.getByRole('button', { name: '저장', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('설정을 저장했습니다');

  const agents = await (
    await page.request.get(`${API}/servers/${server.id}/agents`, {
      headers: HEADERS,
    })
  ).json();
  expect(agents[0].allowed_folders).toEqual(['프로젝트/보고']);
});
