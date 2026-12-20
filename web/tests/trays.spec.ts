import { test, expect } from "@playwright/test";

test("서버 레일에서 서버를 바꾸면 옆 트레이의 채널도 바뀐다", async ({
  page,
}) => {
  const base = "http://127.0.0.1:39743";
  const post = async (path: string, data: object) => {
    const response = await page.request.post(`${base}/api/v1/${path}`, {
      headers: { "X-SynaLogue": "1" },
      data,
    });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  };
  await post("signup", {
    username: "traytest",
    email: "tray@example.test",
    display_name: "트레이 테스트",
    password: "test-pass-long-password",
    invite: "dev-only",
  });
  for (const name of ["기획", "개발"]) {
    const { id } = await post("servers", { name });
    const channel = await post(`servers/${id}/channels`, {
      name: `${name}회의`,
      project_id: null,
    });
    await post(`servers/${id}/channels/${channel.id}/messages`, {
      body: `${name}팀 안건`,
      client_id: crypto.randomUUID(),
    });
  }
  await page.setViewportSize({ width: 1366, height: 850 });
  await page.goto(base);
  const railNav = page.getByRole("complementary", { name: "서버 전환 레일" });
  const tray = page.getByRole("complementary", { name: "탐색 사이드바" });
  for (const name of ["기획", "개발", "기획"]) {
    const server = railNav.getByRole("link", { name: `서버: ${name}`, exact: true });
    await server.click({ timeout: 5000 });
    const channel = tray.getByText(`${name}회의`, { exact: true });
    await expect(channel).toBeVisible();
    const rail = await server.boundingBox();
    const item = await channel.boundingBox();
    expect(rail!.x).toBeLessThan(90);
    expect(item!.x).toBeGreaterThan(rail!.x + rail!.width);
    await channel.click();
    await expect(
      page.getByText(`${name}팀 안건`, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(name === "기획" ? "개발회의" : "기획회의", {
        exact: true,
      }),
    ).toHaveCount(0);
  }
  await page.screenshot({ path: "test-results/trays.png" });
  await page.getByRole("button", { name: "사이드바 접기" }).click();
  await expect(railNav).toBeVisible();
  await expect(tray).not.toBeInViewport();
  await page.getByRole("button", { name: "사이드바 펼치기" }).click();
  await expect(tray).toBeInViewport();
  await expect(page.getByText("기획팀 안건", { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '스레드', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '스레드 및 메시지 작업' });
  await expect(panel.getByRole('button', { name: '스레드 새로고침' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await railNav.getByRole('button', {name: '다크 모드로 전환'}).click();
  await expect(railNav.getByRole('button', {name: '라이트 모드로 전환'})).toBeVisible();
  await page.screenshot({path:'test-results/server-dark.png'});
  await page.setViewportSize({width:390,height:850});
  const menu = page.getByRole('button', {name:'메뉴 열기',exact:true});
  await menu.click();
  const drawer = page.getByRole('dialog',{name:'전체 메뉴'});
  await drawer.getByRole('link',{name:'개발',exact:true}).click();
  await drawer.getByRole('button',{name:'개발회의',exact:true}).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByText('개발팀 안건', {exact:true})).toBeVisible();
  await menu.click();
  await page.screenshot({path:'test-results/drawer.png'});
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
