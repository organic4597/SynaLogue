import { expect, test, type Page } from "@playwright/test";

const base = "http://127.0.0.1:39743";

async function post(page: Page, path: string, data: object) {
  const response = await page.request.post(`${base}/api/v1/${path}`, {
    headers: { "X-SynaLogue": "1" },
    data,
  });
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function signup(page: Page) {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  await post(page, "signup", {
    username: `motion${suffix}`,
    display_name: "모션 시험",
    email: `motion${suffix}@example.test`,
    password: "test-pass-long-password",
    invite: "dev-only",
  });
}

async function recordAnimations(page: Page) {
  await page.addInitScript(() => {
    const w = window as typeof window & { __synaAnimations?: unknown[][] };
    w.__synaAnimations = [];
    const original = Element.prototype.animate;
    Element.prototype.animate = function (...args: unknown[]) {
      w.__synaAnimations!.push(args);
      return original.apply(this, args as Parameters<typeof original>);
    };
  });
}

test("라우트 전환에 부드러운 모션을 적용한다", async ({ page }) => {
  await recordAnimations(page);
  await signup(page);
  await page.goto(base);
  await page.getByRole("link", { name: "문서", exact: true }).click();
  await expect(page.getByLabel("문서 탐색기")).toBeVisible();
  const count = await page.evaluate(
    () => (window as typeof window & { __synaAnimations?: unknown[][] }).__synaAnimations?.length ?? 0,
  );
  expect(count).toBeGreaterThan(0);
});

test("reduced motion에서는 라우트 이동 애니메이션을 실행하지 않는다", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await recordAnimations(page);
  await signup(page);
  await page.goto(base);
  await page.getByRole("link", { name: "문서", exact: true }).click();
  await expect(page.getByLabel("문서 탐색기")).toBeVisible();
  const count = await page.evaluate(
    () => (window as typeof window & { __synaAnimations?: unknown[][] }).__synaAnimations?.length ?? 0,
  );
  expect(count).toBe(0);
});

test("탭 패널에 진입 모션 클래스를 적용한다", async ({ page }) => {
  await signup(page);
  await page.goto(`${base}/#설정`);
  await page.getByRole("tab", { name: /화면 · 알림/ }).click();
  const animation = await page
    .locator("form.syna-enter")
    .first()
    .evaluate((el) => getComputedStyle(el).animationName);
  expect(animation).toBe("syna-enter");
});

test("지연된 알림 로딩에 공통 스켈레톤을 표시한다", async ({ page }) => {
  await signup(page);
  await page.goto(base);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/notifications*", async (route) => {
    await gate;
    await route.continue();
  });

  await page.locator('.rail-item[aria-label="알림함"]').click();
  const status = page.getByRole("status", { name: "알림을 불러오는 중…" });
  await expect(status).toBeVisible();
  await expect(status.locator(".syna-skeleton").first()).toHaveAttribute("aria-hidden", "true");

  release();
  await expect(status).toBeHidden();
  await expect(page.getByText("표시할 알림이 없습니다.")).toBeVisible();
});

test("모바일 390px에서 가로 overflow가 없다", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signup(page);
  await page.goto(`${base}/#설정`);
  await page.getByRole("tab", { name: /화면 · 알림/ }).click();
  await expect(page.locator("form.syna-enter").first()).toBeVisible();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
});