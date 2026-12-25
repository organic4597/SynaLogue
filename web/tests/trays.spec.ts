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
  await expect(page.getByRole('heading',{name:'홈',level:1})).toBeVisible();
  for (const route of ['홈','알림함']) {
    await expect(page.locator(`aside a[href="#${route}"]:visible`)).toHaveCount(1);
  }
  // 소통은 레일 아이콘과 작업 공간의 드롭다운 행 두 곳에 둔다.
  await expect(page.locator('aside a[href="#소통/대화"]:visible')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '소통', exact: true })).toBeVisible();
  await expect(page.locator('main a[href="#문서"]')).toHaveCount(1);
  await page.keyboard.press('Control+k');
  const quick = page.getByRole('searchbox',{name:'빠른 이동 검색'});
  await quick.fill('문서');
  await quick.press('ArrowDown');
  await expect(page.getByRole('dialog',{name:'빠른 이동'}).getByRole('button',{name:/문서/}).first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading',{name:'문서',level:1})).toBeVisible();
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
  const composer = page.getByRole('textbox', { name: '메시지 입력' });
  await composer.fill('기획회의 전용 초안');
  await tray.getByRole('button', {name:'일반', exact:true}).click();
  await expect(composer).toHaveValue('');
  await page.goBack();
  await expect(composer).toHaveValue('기획회의 전용 초안');
  await composer.clear();
  await page.reload();
  await expect(page.getByText('기획팀 안건', {exact:true})).toBeVisible();
  await page.mouse.move(900,600);
  for (const name of ['브랜드 디자인', '웹사이트 개편']) {
    await tray.getByRole('button', {name:'프로젝트 만들기', exact:true}).click();
    const form = page.getByRole('dialog',{name:'새 프로젝트 만들기'});
    await form.getByLabel('프로젝트 이름').fill(name);
    await form.getByLabel('공개 범위').selectOption('server_all');
    await form.getByLabel('프로젝트 저장 한도 (MB)').fill('50');
    await form.getByRole('button',{name:'만들기'}).click();
    await expect(tray.getByRole('button',{name,exact:true})).toHaveAttribute('aria-expanded','true');
  }
  await tray.getByRole('button',{name:'웹사이트 개편에 채널 추가'}).click();
  const add = page.getByRole('dialog',{name:'새 채널 만들기'});
  await expect(add.getByLabel('채널 소속 프로젝트').locator('option:checked')).toHaveText('웹사이트 개편');
  await add.getByLabel('새 채널 이름').fill('레이아웃');
  await add.getByRole('button',{name:'만들기'}).click();
  const folder = tray.getByRole('button',{name:'웹사이트 개편',exact:true});
  const child = tray.getByRole('button',{name:'레이아웃',exact:true});
  await expect(child).toHaveAttribute('aria-current','page');
  await folder.click();
  await expect(child).toBeHidden();
  await expect(tray.getByRole('button',{name:'일반',exact:true}).first()).toBeVisible();
  await page.reload();
  await expect(child).toHaveAttribute('aria-current','page');
  await page.screenshot({path:'test-results/projects.png'});
  await tray.getByRole('button',{name:'기획회의',exact:true}).click();
  await expect(page.getByRole('button',{name:'파일 첨부',exact:true})).toBeVisible();
  await page.screenshot({ path: "test-results/trays.png" });
  await page.getByRole("button", { name: "사이드바 접기" }).click();
  await expect(railNav).toBeVisible();
  await expect(tray).not.toBeInViewport();
  await page.getByRole("button", { name: "사이드바 펼치기" }).click();
  await expect(tray).toBeInViewport();
  await expect(page.getByText("기획팀 안건", { exact: true })).toBeVisible();
  await page.locator('article').filter({hasText:'기획팀 안건'}).hover();
  await expect(page.locator('article').getByRole('button',{name:'작업 등록'})).toHaveCount(0);
  await page.getByRole('button', { name: '스레드 및 메시지 작업', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '스레드 및 메시지 작업' });
  await expect(panel.getByRole('button', { name: '스레드 새로고침' })).toBeVisible();
  await expect(panel.getByRole('button',{name:'작업 등록',exact:true})).toBeVisible();
  await expect(panel.getByRole('button',{name:'결정 기록',exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await railNav.getByRole('button', {name: '다크 모드로 전환'}).click();
  await expect(railNav.getByRole('button', {name: '라이트 모드로 전환'})).toBeVisible();
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map(a => a.finished)));
  await page.screenshot({path:'test-results/server-dark.png'});
  await page.setViewportSize({width:390,height:850});
  const menu = page.getByRole('button', {name:'메뉴 열기',exact:true});
  await menu.click();
  const drawer = page.getByRole('dialog',{name:'전체 메뉴'});
  await drawer.getByRole('button',{name:'웹사이트 개편',exact:true}).click();
  await expect(drawer.getByRole('button',{name:'레이아웃'})).toBeHidden();
  await drawer.getByRole('button',{name:'프로젝트 만들기'}).click();
  const mobileForm = page.getByRole('dialog',{name:'새 프로젝트 만들기'});
  await mobileForm.getByLabel('프로젝트 이름').fill('모바일 디자인');
  await mobileForm.getByLabel('공개 범위').selectOption('restricted');
  await mobileForm.getByLabel('프로젝트 저장 한도 (MB)').fill('10');
  await mobileForm.getByRole('button',{name:'만들기'}).click();
  await expect(drawer).toHaveCount(0);
  await menu.click();
  await expect(drawer.getByRole('button',{name:'모바일 디자인 (제한됨)'})).toHaveAttribute('aria-expanded','true');
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map(a => a.finished)));
  await page.screenshot({path:'test-results/mobile-projects.png'});
  await drawer.getByRole('link',{name:'개발',exact:true}).click();
  await drawer.getByRole('button',{name:'개발회의',exact:true}).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByText('개발팀 안건', {exact:true})).toBeVisible();
  await menu.click();
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map(a => a.finished)));
  await page.screenshot({path:'test-results/drawer.png'});
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await page.getByRole('link', {name:'소통',exact:true}).click();
  await page.getByRole('button',{name:'친구 찾기',exact:true}).click();
  await expect(page.getByRole('heading',{name:/친구/}).first()).toBeVisible();
  await menu.click();
  await expect(drawer.getByRole('button',{name:'계정 삭제'})).toHaveCount(0);
  await drawer.getByRole('button',{name:'내 계정 설정'}).click();
  await expect(drawer.getByRole('button',{name:'계정 삭제'})).toBeVisible();
  await drawer.getByRole('button',{name:'프로필 메뉴 닫기'}).click();
  await expect(drawer.getByRole('button',{name:'계정 삭제'})).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
