import { test, expect } from "@playwright/test";
const url = "http://127.0.0.1:39743/api/v1";
const headers = { "X-SynaLogue": "1" };
test("초대 가입 · 세션 · 로그인 · 탈퇴한 세션 거부", async ({ request: r }) => {
  const data = {
    email: "user@example.test",
    password: "unique-long-example!",
    username: "user",
    display_name: "테스트",
    invite: "dev-only",
  };
  expect((await r.post(url + "/signup", { data })).status()).toBe(403);
  expect(
    (
      await r.post(url + "/signup", {
        headers,
        data: { ...data, invite: "invalid" },
      })
    ).ok(),
  ).toBeFalsy();
  expect((await r.post(url + "/signup", { headers, data })).ok()).toBeTruthy();
  expect((await (await r.get(url + "/me")).json()).username).toBe("user");
  expect(
    (
      await r.post(url + "/operator/invites", { headers, data: { uses: 2 } })
    ).status(),
  ).toBe(403);
  await r.post(url + "/logout", { headers });
  expect((await r.get(url + "/me")).status()).toBe(401);
  expect((await r.post(url + "/login", { headers, data })).ok()).toBeTruthy();
});
test('OAuth 시작과 잘못된 상태 거부 (외부 통신 없음)',async({request:r})=>{
 const list=await (await r.get(url+'/oauth/providers')).json()
 expect(list.sort()).toEqual(['github','google'])
 for(const provider of list){
 const prefix=url+'/oauth/'+provider
 const start=await r.post(prefix+'/start',{headers,data:{}})
 expect(start.ok(),await start.text()).toBeTruthy()
 const link=new URL((await start.json()).url)
 expect(link.searchParams.get('code_challenge_method')).toBe('S256')
 expect(link.searchParams.get('redirect_uri')).toBe(prefix+'/callback')
 const callback=await r.get(prefix+'/callback?code=unused&state=invalid',{maxRedirects:0})
 expect(callback.status()).toBe(403)
 }
})
