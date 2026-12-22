import { test, expect } from "@playwright/test";
test("첨부 원문, 사용량과 권한 회수", async ({ playwright }) => {
  const client = async (username: string) => {
    const r = await playwright.request.newContext({
      baseURL: "http://127.0.0.1:39743/api/v1/",
      extraHTTPHeaders: { "X-SynaLogue": "1" },
    });
    const user = await r.post("signup", {
      data: {
        username,
        email: username + "@example.test",
        password: "test-pass-long-password",
        display_name: username,
        invite: "dev-only",
      },
    });
    expect(user.ok()).toBeTruthy();
    return { r, id: (await user.json()).id };
  };
  const { r } = await client("writer"),
    { r: reader, id } = await client("reader");
  const res = await r.post("notes", {
    data: { title: "첨부", body: "본문", approval_required: false },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const note = "notes/" + (await res.json()).id;
  const noteBytes = Buffer.byteLength("본문");
  const files = note + "/attachments",
    bytes = Buffer.from("가나다\r\n\0");
  const upload = await r.post(files, {
    multipart: {
      file: { name: "가나다.txt", mimeType: "text/plain", buffer: bytes },
    },
  });
  expect(upload.ok(), await upload.text()).toBeTruthy();
  const file = files + "/" + (await upload.json()).attachment.id;
  expect((await (await r.get("me")).json()).used).toBe(
    bytes.length + noteBytes,
  );
  expect((await reader.get(file)).ok()).toBeFalsy();
  expect(
    (
      await r.post(note + "/shares", {
        data: { username: "reader", edit: false },
      })
    ).ok(),
  ).toBeTruthy();
  expect(await (await reader.get(file)).body()).toEqual(bytes);
  expect((await reader.delete(file)).ok()).toBeFalsy();
  expect((await r.delete(note + "/shares/" + id)).ok()).toBeTruthy();
  expect((await reader.get(file)).ok()).toBeFalsy();
  expect((await r.delete(file)).ok()).toBeTruthy();
  expect((await (await r.get("me")).json()).used).toBe(noteBytes);
  await r.dispose();
  await reader.dispose();
});
