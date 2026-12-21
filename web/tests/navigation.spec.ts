import { test, expect } from "@playwright/test";

test("화면을 열고 목록을 불러오는 동안 탐색 메뉴가 움직이지 않는다", async ({
  page,
}) => {
  const base = "http://127.0.0.1:39743";
  const post = async (path: string, data: object) => {
    const response = await page.request.post(`${base}/api/v1/${path}`, {
      headers: { "X-SynaLogue": "1" },
      data,
    });
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  await post("signup", {
    username: "stabletest",
    display_name: "탐색 테스트",
    email: "stable@example.test",
    password: "test-pass-long-password",
    invite: "dev-only",
  });
  const { id } = await post("servers", { name: "기획팀" });
  await post(`servers/${id}/channels`, { name: "회의", project_id: null });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(base);
  const sidebar = page.getByRole("complementary", { name: "탐색 사이드바" });
  const docs = sidebar.getByRole("link", { name: "문서", exact: true });
  await expect(docs).toBeVisible();
  const positions = await sidebar.evaluateHandle((root) => {
    const samples = new Set<string>();
    function sample() {
      samples.add(
        JSON.stringify(
          Array.from(root.querySelectorAll("nav a"), (link) => {
            const { x, y } = link.getBoundingClientRect();
            return [link.textContent, x, y];
          }),
        ),
      );
      frame = requestAnimationFrame(sample);
    }
    let frame = 0;
    sample();
    return () => {
      cancelAnimationFrame(frame);
      return [...samples];
    };
  });
  await docs.click();
  await expect(page.getByLabel("문서 탐색기")).toBeVisible();
  let resume!: () => void;
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(`**/api/v1/servers/${id}`, async (route) => {
    await blocked;
    await route.continue();
  });
  const request = page.waitForRequest(`**/api/v1/servers/${id}`);
  await page.getByRole("link", { name: "서버: 기획팀" }).click();
  await request;
  await expect(page.getByText("서버 데이터를 불러오는 중...")).toBeVisible();
  resume();
  await expect(
    sidebar.getByRole("button", { name: "회의", exact: true }),
  ).toBeVisible();
  expect(await positions.evaluate((stop) => stop())).toHaveLength(1);
  const tabs = page.getByRole("tablist", { name: "보기 전환" });
  for (const width of [1280, 900, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const start = (await tabs.boundingBox())!.y;
    for (const tab of await tabs.getByRole("tab").all()) {
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      expect((await tabs.boundingBox())!.y).toBe(start);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  const start = (await docs.boundingBox())!.y;
  await page.getByRole("link", { name: "대화", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "친구 찾기", exact: true }),
  ).toBeVisible();
  expect((await docs.boundingBox())!.y).toBe(start);
});
