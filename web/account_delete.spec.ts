import { randomUUID } from "node:crypto";
import {
  test,
  expect,
  request,
  type APIRequestContext,
} from "@playwright/test";

const BASE_URL =
  process.env.SYNALOGUE_TEST_URL ?? "http://127.0.0.1:39743/api/v1/";
const HEADERS = { "X-SynaLogue": "1" };
const PASSWORD = "test-pass-long-password";

type TestUser = {
  ctx: APIRequestContext;
  id: string;
  username: string;
  email: string;
};

async function signupUser(prefix: string): Promise<TestUser> {
  const ctx = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: HEADERS,
  });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  const username = `${prefix}${suffix}`.toLowerCase();
  const email = `${username}@example.test`;
  const res = await ctx.post("signup", {
    data: {
      email,
      username,
      display_name: `삭제 테스트 ${prefix}`,
      password: PASSWORD,
      invite: "dev-only",
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
  const body = (await res.json()) as { id: string };
  return { ctx, id: body.id, username, email };
}

test("계정 삭제는 인증과 비밀번호를 요구한다", async () => {
  const user = await signupUser("auth");
  try {
    const anon = await request.newContext({
      baseURL: BASE_URL,
      extraHTTPHeaders: HEADERS,
    });
    const unauth = await anon.delete("account", {
      data: { password: PASSWORD },
    });
    expect(unauth.status()).toBe(401);
    await anon.dispose();

    const noHeader = await request.newContext({
      baseURL: BASE_URL,
      storageState: await user.ctx.storageState(),
    });
    const forbidden = await noHeader.delete("account", {
      data: { password: PASSWORD },
    });
    expect(forbidden.status()).toBe(403);
    await noHeader.dispose();

    const wrong = await user.ctx.delete("account", {
      data: { password: "wrong-password" },
    });
    expect(wrong.status()).toBe(401);
    expect((await user.ctx.get("me")).ok()).toBe(true);
  } finally {
    await user.ctx.dispose();
  }
});

test("계정 삭제는 개인 자료를 지우고 팀·소셜 기록은 익명으로 남긴다", async () => {
  const owner = await signupUser("owner");
  const member = await signupUser("member");
  try {
    const noteRes = await owner.ctx.post("notes", {
      data: {
        title: "개인 비밀 문서",
        body: "현재 PII 본문",
        approval_required: false,
      },
    });
    expect(noteRes.ok(), await noteRes.text()).toBe(true);
    const note = (await noteRes.json()) as { id: string };

    const shareRes = await owner.ctx.post(`notes/${note.id}/shares`, {
      data: { username: member.username, edit: false },
    });
    expect(shareRes.ok(), await shareRes.text()).toBe(true);

    const uploadRes = await owner.ctx.post(`notes/${note.id}/attachments`, {
      multipart: {
        file: {
          name: "pii.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("pii attachment"),
        },
      },
    });
    expect(uploadRes.ok(), await uploadRes.text()).toBe(true);
    const uploaded = (await uploadRes.json()) as { attachment: { id: string } };

    const sharedBefore = (await (
      await member.ctx.get("notes")
    ).json()) as Array<{ id: string }>;
    expect(sharedBefore.some((n) => n.id === note.id)).toBe(true);

    const srvRes = await member.ctx.post("servers", {
      data: { name: "탈퇴 검증 서버" },
    });
    expect(srvRes.ok(), await srvRes.text()).toBe(true);
    const srv = (await srvRes.json()) as { id: string };
    const detailBefore = (await (
      await member.ctx.get(`servers/${srv.id}`)
    ).json()) as {
      channels: Array<{ id: string; name: string; project_id: string | null }>;
    };
    const general = detailBefore.channels.find(
      (c) => c.project_id === null && c.name === "일반",
    );
    expect(general).toBeDefined();

    const inviteRes = await member.ctx.post(`servers/${srv.id}/invites`, {
      data: {},
    });
    expect(inviteRes.ok(), await inviteRes.text()).toBe(true);
    const { code } = (await inviteRes.json()) as { code: string };
    const joinRes = await owner.ctx.post("servers/join", { data: { code } });
    expect(joinRes.ok(), await joinRes.text()).toBe(true);

    const msgRes = await owner.ctx.post(
      `servers/${srv.id}/channels/${general!.id}/messages`,
      {
        data: { body: "작성자 기록은 남는다", client_id: randomUUID() },
      },
    );
    expect(msgRes.ok(), await msgRes.text()).toBe(true);
    const msg = (await msgRes.json()) as { id: string };

    const requestRes = await member.ctx.post("social/requests", {
      data: { username: owner.username },
    });
    expect(requestRes.ok(), await requestRes.text()).toBe(true);
    const incoming = (await (
      await owner.ctx.get("social/requests")
    ).json()) as {
      incoming: Array<{ id: string }>;
    };
    expect(incoming.incoming).toHaveLength(1);
    const acceptRes = await owner.ctx.post(
      `social/requests/${incoming.incoming[0].id}/accept`,
    );
    expect(acceptRes.ok(), await acceptRes.text()).toBe(true);

    const deleted = await owner.ctx.delete("account", {
      data: { password: PASSWORD },
    });
    expect(deleted.ok(), await deleted.text()).toBe(true);
    expect(await deleted.json()).toEqual({ deleted: true });

    expect((await owner.ctx.get("me")).status()).toBe(401);
    const anon = await request.newContext({
      baseURL: BASE_URL,
      extraHTTPHeaders: HEADERS,
    });
    const login = await anon.post("login", {
      data: { email: owner.email, password: PASSWORD },
    });
    expect(login.status()).toBe(401);
    await anon.dispose();

    const notesAfter = (await (await member.ctx.get("notes")).json()) as Array<{
      id: string;
    }>;
    expect(notesAfter.some((n) => n.id === note.id)).toBe(false);
    expect((await member.ctx.get(`notes/${note.id}`)).status()).toBe(404);
    expect(
      (
        await member.ctx.get(
          `notes/${note.id}/attachments/${uploaded.attachment.id}`,
        )
      ).status(),
    ).toBe(404);

    const detailAfter = (await (
      await member.ctx.get(`servers/${srv.id}`)
    ).json()) as {
      members: Array<{ id: string; username: string; display_name: string }>;
    };
    const tombstone = detailAfter.members.find((m) => m.id === owner.id);
    expect(tombstone).toBeDefined();
    expect(tombstone!.display_name).toBe("익명 사용자");
    expect(tombstone!.username).not.toBe(owner.username);
    expect(tombstone!.username).toMatch(/^[a-z0-9_]{3,32}$/);

    const messages = (await (
      await member.ctx.get(`servers/${srv.id}/channels/${general!.id}/messages`)
    ).json()) as Array<{ id: string; author_id: string; body: string }>;
    expect(
      messages.some((m) => m.id === msg.id && m.author_id === owner.id),
    ).toBe(true);

    const friends = (await (await member.ctx.get("social/friends")).json()) as {
      friends: Array<{
        user_id: string;
        username: string;
        display_name: string;
      }>;
    };
    const friend = friends.friends.find((f) => f.user_id === owner.id);
    expect(friend).toBeDefined();
    expect(friend!.display_name).toBe("익명 사용자");
    expect(friend!.username).not.toBe(owner.username);
  } finally {
    await owner.ctx.dispose();
    await member.ctx.dispose();
  }
});
