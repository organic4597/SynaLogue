import { test, expect } from "@playwright/test";

test("에디터 더보기 0px 고정, 노션/옵시디언 편집(커서·템플릿 실시간 렌더링·우클릭·머메이드·콜아웃·수식), 개인/서버 경계 및 서버 캐시/스켈레톤", async ({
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
    username: "uxcrafttest",
    display_name: "UX 장인",
    email: "uxcraft@example.test",
    password: "test-pass-long-password",
    invite: "dev-only",
  });

  const richBody = [
    "---",
    "author: 장인",
    "tags: obsidian, notion",
    "---",
    "",
    "# 아키텍처 개요",
    "",
    "핵심 문장은 ==형광펜 강조==로 표시하고 수식은 $E=mc^2$ 입니다.",
    "",
    ":::callout info 회의 개요",
    "- **일시**: 2026-12-22",
    "- **관련 문서**: [[프로젝트 홈]]",
    ":::",
    "",
    ":::columns",
    ":::col",
    "### 이번 주 완료",
    "- [x] 핵심 기능 구현",
    ":::",
    ":::col",
    "### 다음 주 계획",
    "- [ ] 통합 검증",
    ":::",
    ":::",
    "",
    "| 과제 | 상태 | 비고 |",
    "| --- | --- | --- |",
    "| 과제 A | 진행 중 | [[관련 스펙]] |",
    "",
    ":::toggle 참고 자료",
    "세부 메모입니다.",
    ":::",
    "",
    "> [!TIP]- 접히는 옵시디언 팁",
    "> 클릭하면 펼쳐집니다.",
    "",
    "```mermaid",
    "flowchart LR",
    '  A["사용자"] --> B["에이전트"]',
    "```",
    "",
    "우클릭 테스트 줄",
  ].join("\n");

  const note = await post("notes", {
    title: "에디터 툴바 테스트",
    body: richBody,
  });
  const srvA = await post("servers", { name: "알파팀" });
  const srvB = await post("servers", { name: "베타팀" });
  await post(`servers/${srvA.id}/channels`, { name: "공지", project_id: null });
  await post(`servers/${srvB.id}/channels`, { name: "개발", project_id: null });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${base}/#홈`);

  // 1. Personal space boundary check on Home + Moneta Hero
  const shell = page.locator(".shell");
  await expect(shell).toHaveAttribute("data-space", "personal");
  await expect(page.locator('[data-space-badge="personal"]')).toContainText("개인 작업공간");
  await expect(page.locator(".home-moneta-hero")).toBeVisible();

  // 2. Editor "더보기" floating menu: ZERO toolbar displacement
  await page.goto(`${base}/#문서/${note.id}`);
  await expect(shell).toHaveAttribute("data-space", "personal");

  const focusBtn = page.getByRole("button", { name: "집중 편집" });
  const findBtn = page.getByRole("button", { name: "문서 내 찾기" });
  const moreSummary = page.locator(".document-options > summary");
  await expect(focusBtn).toBeVisible();
  await expect(moreSummary).toBeVisible();

  const focusBefore = (await focusBtn.boundingBox())!;
  const findBefore = (await findBtn.boundingBox())!;
  const moreBefore = (await moreSummary.boundingBox())!;

  await moreSummary.click();
  await expect(page.locator(".document-options-menu")).toBeVisible();
  await expect(page.getByRole("button", { name: "내보내기", exact: true })).toBeVisible();

  const focusAfter = (await focusBtn.boundingBox())!;
  const findAfter = (await findBtn.boundingBox())!;
  const moreAfter = (await moreSummary.boundingBox())!;

  expect(Math.abs(focusAfter.x - focusBefore.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(focusAfter.y - focusBefore.y)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(findAfter.x - findBefore.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(findAfter.y - findBefore.y)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(moreAfter.x - moreBefore.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(moreAfter.y - moreBefore.y)).toBeLessThanOrEqual(0.5);

  // Page comfort settings: toggle outline TOC from floating menu
  await page.getByRole("button", { name: /문서 목차/ }).click();
  await expect(page.locator(".document-options-menu")).toBeHidden();
  await expect(page.getByRole("navigation", { name: "문서 목차" })).toBeVisible();
  await expect(page.locator(".writing-outline-item").first()).toContainText("아키텍처 개요");

  // 3. Live Template Formats & Visible Caret/Active-Line inside Edit Mode!
  const editorBody = page.locator(".writing-body");
  await expect(editorBody.locator(".cm-live-callout").first()).toBeVisible();
  await expect(editorBody.locator(".cm-live-columns")).toBeVisible();
  await expect(editorBody.locator(".cm-live-table")).toBeVisible();
  await expect(editorBody.locator(".cm-live-toggle")).toBeVisible();
  await expect(editorBody.locator(".cm-live-mermaid svg")).toBeVisible({ timeout: 15000 });

  // Click last line -> active line highlight & crisp CodeMirror cursor are rendered
  await editorBody.locator(".cm-line").last().click();
  await expect(editorBody.locator(".cm-activeLine")).toBeVisible();
  await expect(editorBody.locator(".cm-cursor")).toBeAttached();

  // Right-click context menu -> convert line to Heading 2
  await editorBody.locator(".cm-line").last().click({ button: "right" });
  const ctxMenu = page.getByRole("dialog", { name: "문서 편집 빠른 메뉴" });
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole("button", { name: "제목 2" }).click();
  await expect(ctxMenu).toBeHidden();
  await expect(editorBody.locator(".cm-line").last()).toContainText("우클릭 테스트 줄");
  await expect(editorBody.locator(".cm-line").last().locator(".md-h2").first()).toBeVisible();

  // 4. Full Markdown compatibility in Preview: Frontmatter, Highlight, Foldable Obsidian Callout, KaTeX Math, Mermaid SVG
  await page.getByRole("group", { name: "보기 모드" }).getByText("미리보기").click();
  const preview = page.locator(".md-preview");
  await expect(preview.locator(".md-frontmatter")).toContainText("author");
  await expect(preview.locator("mark.md-highlight")).toHaveText("형광펜 강조");
  await expect(preview.locator(".katex")).toBeVisible();
  await expect(preview.locator("details summary", { hasText: "접히는 옵시디언 팁" })).toBeVisible();
  await expect(preview.locator(".md-mermaid-canvas svg")).toBeVisible({ timeout: 15000 });

  // 5. Team server space boundary + full-geometry skeleton on first uncached load
  let releaseB!: () => void;
  const holdB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  await page.route(`**/api/v1/servers/${srvB.id}`, async (route) => {
    await holdB;
    await route.continue();
  });

  // Load Server A first so it gets cached
  await page.getByRole("link", { name: "서버: 알파팀" }).click();
  await expect(shell).toHaveAttribute("data-space", "server");
  await expect(page.locator('[data-space-badge="server"]')).toContainText("팀 서버 · 알파팀");
  await expect(page.getByRole("button", { name: "공지", exact: true })).toBeVisible();

  // Now switch to uncached Server B -> full-geometry skeleton must appear while delayed
  await page.getByRole("link", { name: "서버: 베타팀" }).click();
  await expect(page.locator(".team-skeleton")).toBeVisible();
  await expect(page.locator(".team-skeleton-stream")).toBeVisible();
  await expect(page.getByText("서버 데이터를 불러오는 중...")).toBeVisible();
  releaseB();
  await expect(page.getByRole("button", { name: "개발", exact: true })).toBeVisible();

  // 6. Instant SWR cache switching back to Server A even while network refresh is delayed
  let releaseARefresh!: () => void;
  const holdARefresh = new Promise<void>((resolve) => {
    releaseARefresh = resolve;
  });
  await page.route(`**/api/v1/servers/${srvA.id}`, async (route) => {
    await holdARefresh;
    await route.continue();
  });

  await page.getByRole("link", { name: "서버: 알파팀" }).click();
  await expect(page.getByRole("button", { name: "공지", exact: true })).toBeVisible();
  await expect(page.locator(".team-skeleton")).toHaveCount(0);
  releaseARefresh();

  // 7. Responsive zero-overflow across QHD, Desktop, Mobile
  for (const vp of [
    { width: 2560, height: 1440 },
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(vp);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(sw).toBeLessThanOrEqual(vp.width);
  }
});
