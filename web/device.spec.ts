import {test,expect} from '@playwright/test';
test('계정 전환 후 이전 사용자 문서를 검색할 수 없다',async({page})=>{
 const signup=async(name:string)=>{
  await page.locator('input[name=email]').fill(name+'@example.test');
  await page.locator('input[name=password]').fill('test-pass-long-password');
  await page.locator('input[name=username]').fill(name);
  await page.locator('input[name=display_name]').fill('사용자');
  await page.locator('input[name=invite]').fill('dev-only');
  await page.getByRole('button',{name:'가입하기'}).click();
  await expect(page.getByRole('heading',{name:'홈',level:1})).toBeVisible();
 };
 await page.goto('http://127.0.0.1:39743/');await page.getByRole('button',{name:'초대 코드로 가입'}).click();
 await signup('device_a');
 expect((await page.request.post('http://127.0.0.1:39743/api/v1/notes',{headers:{'X-SynaLogue':'1'},data:{title:'A전용기밀',body:'숨겨진 내용',approval_required:false}})).ok()).toBeTruthy();
 await page.reload();await page.getByRole('button',{name:'로그아웃'}).click();
 await page.getByRole('button',{name:'초대 코드로 가입'}).click();await signup('device_b');
 await page.getByRole('link',{name:'정리',exact:true}).click();
 await expect(page.getByRole('heading',{name:'정리',level:1})).toBeVisible();
 await page.locator('input[type=search]').first().fill('A전용기밀');
 await expect(page.getByText('A전용기밀')).toHaveCount(0);
 await expect(page.getByText('숨겨진 내용')).toHaveCount(0);
});
