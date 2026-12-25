import AxeBuilder from "@axe-core/playwright";
import {readFile} from "node:fs/promises";
import { test, expect } from "@playwright/test";
test("가입 후 한글 문서 작성과 화면 전환", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {if(r.status()>=500 && r.request().method()!=="PUT")errors.push(r.url())});
  await page.goto("http://127.0.0.1:39743");
  const signup=page.getByRole("button",{name:"초대 코드로 가입"});
  await signup.focus(); await page.keyboard.press("Enter");
  for (const [field, v] of Object.entries({invite:"dev-only",username:"browser",display_name:"한글 사용자",email:"browser@example.test",password:"browser-test-password"}))
    await page.locator(`input[name=${field}]`).fill(v);
  await page.getByRole("button", { name: "가입하기" }).click();
  await page.getByRole("link", { name: "첫 문서 작성하기" }).click();
  await page.getByRole("button", { name: "새 문서", exact: true }).first().click();
  const field=page.locator(".cm-content[contenteditable=true]").first();
  await expect(field).toBeVisible();
  await expect(page.getByText("저장됨",{exact:true})).toBeVisible();
  await field.click();
  let intercepted=false;
  const responses:string[]=[];
  page.on("response",r=>{if(r.request().method()==="PUT")responses.push(r.status()+" "+r.url())});
  page.on("console",m=>{if(m.type()==='error')responses.push("console:"+m.text())});
  await page.route(/\/api\/v1\/notes\/[0-9a-f-]+$/,async route=>{
   if(route.request().method()!=='PUT'||intercepted)return route.continue();
   intercepted=true;
   const res=await route.fetch();expect(res.ok()).toBeTruthy();
   await page.waitForTimeout(2100);
   // The server committed before this response was lost.
   return route.fulfill({response:res,body:'{"error":"의도한 단절"}',status:503,contentType:"application/json"});
  });
  await page.keyboard.insertText("회의 결과와 다음 작업");
  await expect(page.locator(".cm-content").first()).toContainText("회의 결과",{timeout:8000});
  await expect(page.getByRole("button", { name: /저장/,exact:false }).first()).toBeVisible();
  await expect.poll(async()=>page.evaluate(async()=>((await (await fetch('/api/v1/notes')).json()) as any[]).find((n)=>n.title==='새 문서').version),{timeout:8000}).toBe(2);
  expect(intercepted).toBe(true);
  await page.getByRole("button",{name:/저장/,exact:false}).first().click();
  await expect(page.getByRole("region",{name:"충돌 복구 초안"})).toBeVisible({timeout:8000});
  for (const width of [1280, 768, 390]) {
    await page.setViewportSize({width,height:850});
    for (const name of ["문서", "서버", "소통", "홈"]) {
      // 사이드바의 소통은 하위 메뉴를 여는 버튼, 하단 내비에서는 링크다.
      await page.getByRole("link", { name, exact: true }).or(page.getByRole("button", { name, exact: true })).click();
      await expect(page.getByRole("heading",{name,level:1})).toBeVisible();
      await expect(page.getByText("화면을 여는 중…")).toHaveCount(0);
      if(width===390){
        // Let the 150ms enter animation finish so axe measures final contrast.
        await page.waitForTimeout(200);
        const result=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21aa","wcag22aa"]).analyze();
        expect.soft(result.violations.map(v=>[v.id,v.nodes.map(n=>n.target).slice(0,3)]),name).toEqual([]);
      }
      await page.screenshot({path:`test-results/${name}-${width}.png`});
      expect.soft(await page.evaluate(()=>document.documentElement.scrollWidth),`${name} ${width}`).toBeLessThanOrEqual(width);
    }
  }
  await page.reload();
  await page.getByRole("link",{name:/새 문서/}).first().click();
  await expect(page.locator(".cm-content").first()).toContainText("회의 결과");
  const buffer=Buffer.from("\uFEFF# 원문\r\n한글  \r\n");
  await page.getByRole('button',{name:'메뉴 열기',exact:true}).click();
  const chooser=page.waitForEvent("filechooser");
  await page.getByRole("button",{name:"마크다운 파일 새 문서로 가져오기"}).click();
  await (await chooser).setFiles({name:"원문.md",mimeType:"text/markdown",buffer});
  await expect(page.locator(".cm-content").first()).toContainText("원문");
  const trash = page.getByRole('button',{name:'휴지통으로 이동',exact:true});
  await expect(trash).toHaveCount(0);
  await page.locator('.document-options summary').click();
  await expect(trash).toBeVisible();
  const download=page.waitForEvent("download");
  await page.getByRole("button",{name:"내보내기",exact:true}).click();
  expect(await readFile(await (await download).path())).toEqual(buffer);
  expect(errors).toEqual([]);
});

test.setTimeout(90000);
