import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

test("앱 표식과 파비콘은 같은 로고를 그린다", async ({ page }) => {
  const favicon = readFileSync("public/favicon.svg", "utf8").match(/ d="([^"]+)"/)![1];
  await page.goto("http://127.0.0.1:39743/");
  await expect(page.locator(".login-aside .brand-logo path")).toHaveAttribute("d", favicon);
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/favicon.svg?v=2");
});
