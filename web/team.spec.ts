import { randomUUID } from 'node:crypto';
import { test, expect, request, type APIRequestContext } from '@playwright/test';

const BASE_URL = 'http://127.0.0.1:39743/api/v1/';
const HEADERS = { 'X-SynaLogue': '1' };

async function signupUser(prefix: string): Promise<{ ctx: APIRequestContext; id: string; username: string }> {
  const ctx = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: HEADERS });
  const suffix = `${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 1296)
    .toString(36)
    .padStart(2, '0')}`;
  const username = `team${prefix}${suffix}`.toLowerCase();
  const res = await ctx.post('signup', {
    data: {
      email: `${username}@example.test`,
      username,
      display_name: `팀사용자 ${prefix}`,
      password: 'test-pass-long-password',
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
  const body = (await res.json()) as { id: string };
  expect(typeof body.id).toBe('string');
  return { ctx, id: body.id, username };
}

test('team server, invite, restricted ACL, search, dedup, tasks, and archive lifecycle', async () => {
  const owner = await signupUser('a');
  const member = await signupUser('b');
  const outsider = await signupUser('c');

  try {
    const createSrv = await owner.ctx.post('servers', { data: { name: '개발팀 서버' } });
    expect(createSrv.ok(), await createSrv.text()).toBe(true);
    const srv = (await createSrv.json()) as { id: string; name: string; owner_id: string };
    expect(srv.owner_id).toBe(owner.id);

    const listOwner = await owner.ctx.get('servers');
    expect(listOwner.ok()).toBe(true);
    const ownerSrvs = (await listOwner.json()) as Array<{ id: string }>;
    expect(ownerSrvs.some((s) => s.id === srv.id)).toBe(true);

    const detailOwnerRes = await owner.ctx.get(`servers/${srv.id}`);
    expect(detailOwnerRes.ok()).toBe(true);
    const detailOwner = (await detailOwnerRes.json()) as {
      members: Array<{ id: string; username: string; display_name: string }>;
      projects: Array<{ id: string }>;
      channels: Array<{ id: string; name: string; project_id: string | null }>;
      tasks: Array<{ id: string }>;
    };
    const generalCh = detailOwner.channels.find((c) => c.project_id === null && c.name === '일반');
    expect(generalCh).toBeDefined();
    expect(detailOwner.members.some((m) => m.id === owner.id)).toBe(true);

    const deniedBeforeJoin = await member.ctx.get(`servers/${srv.id}`);
    expect(deniedBeforeJoin.ok()).toBe(false);
    expect(deniedBeforeJoin.status()).toBeLessThan(500);

    const deniedOutsiderMsg = await outsider.ctx.get(`servers/${srv.id}/channels/${generalCh!.id}/messages`);
    expect(deniedOutsiderMsg.ok()).toBe(false);
    expect(deniedOutsiderMsg.status()).toBeLessThan(500);

    const nonOwnerInvite = await member.ctx.post(`servers/${srv.id}/invites`, { data: {} });
    expect(nonOwnerInvite.ok()).toBe(false);

    const invRes = await owner.ctx.post(`servers/${srv.id}/invites`, { data: {} });
    expect(invRes.ok(), await invRes.text()).toBe(true);
    const { code } = (await invRes.json()) as { code: string };
    expect(typeof code).toBe('string');

    const joinRes = await member.ctx.post('servers/join', { data: { code } });
    expect(joinRes.ok(), await joinRes.text()).toBe(true);
    const joined = (await joinRes.json()) as { id: string };
    expect(joined.id).toBe(srv.id);

    const reuseInv = await outsider.ctx.post('servers/join', { data: { code } });
    expect(reuseInv.ok()).toBe(false);
    expect(reuseInv.status()).toBeLessThan(500);

    const memberCreateProj = await member.ctx.post(`servers/${srv.id}/projects`, {
      data: { name: '권한없음', visibility: 'server_all', quota: 10 },
    });
    expect(memberCreateProj.ok()).toBe(false);

    const restrRes = await owner.ctx.post(`servers/${srv.id}/projects`, {
      data: { name: '보안 프로젝트', visibility: 'restricted', quota: 500 },
    });
    expect(restrRes.ok(), await restrRes.text()).toBe(true);
    const restrProj = (await restrRes.json()) as {
      id: string;
      visibility: string;
      member_ids: string[];
      archived: boolean;
    };
    expect(restrProj.visibility).toBe('restricted');
    expect(restrProj.member_ids).toEqual([owner.id]);
    expect(restrProj.archived).toBe(false);

    const ownerAfterRestr = (await (await owner.ctx.get(`servers/${srv.id}`)).json()) as {
      channels: Array<{ id: string; project_id: string | null }>;
    };
    const restrCh = ownerAfterRestr.channels.find((c) => c.project_id === restrProj.id);
    expect(restrCh).toBeDefined();

    const secretMsgRes = await owner.ctx.post(`servers/${srv.id}/channels/${restrCh!.id}/messages`, {
      data: { body: '기밀키워드alpha 논의', client_id: randomUUID() },
    });
    expect(secretMsgRes.ok(), await secretMsgRes.text()).toBe(true);
    const secretMsg = (await secretMsgRes.json()) as { id: string; seq: number };

    const badAssigneeTask = await owner.ctx.post(`servers/${srv.id}/tasks`, {
      data: {
        title: '권한없는 담당자 작업',
        channel_id: restrCh!.id,
        message_id: secretMsg.id,
        assignee_id: member.id,
        due: '2026-12-31',
        decision: false,
      },
    });
    expect(badAssigneeTask.ok()).toBe(false);
    expect(badAssigneeTask.status()).toBeLessThan(500);

    const restrTaskRes = await owner.ctx.post(`servers/${srv.id}/tasks`, {
      data: {
        title: '보안 점검',
        channel_id: restrCh!.id,
        message_id: secretMsg.id,
        assignee_id: owner.id,
        due: '2026-12-31',
        decision: true,
      },
    });
    expect(restrTaskRes.ok(), await restrTaskRes.text()).toBe(true);
    const restrTask = (await restrTaskRes.json()) as { id: string; status: string; decision: boolean };
    expect(restrTask.status).toBe('todo');
    expect(restrTask.decision).toBe(true);

    const memberViewHidden = (await (await member.ctx.get(`servers/${srv.id}`)).json()) as {
      projects: Array<{ id: string }>;
      channels: Array<{ id: string }>;
      tasks: Array<{ id: string }>;
    };
    expect(memberViewHidden.projects.some((p) => p.id === restrProj.id)).toBe(false);
    expect(memberViewHidden.channels.some((c) => c.id === restrCh!.id)).toBe(false);
    expect(memberViewHidden.tasks.some((t) => t.id === restrTask.id)).toBe(false);

    expect((await member.ctx.get(`servers/${srv.id}/channels/${restrCh!.id}/messages?q=alpha`)).ok()).toBe(false);
    expect((await member.ctx.patch(`servers/${srv.id}/tasks/${restrTask.id}`, { data: { status: 'doing' } })).ok()).toBe(false);

    const grantRes = await owner.ctx.patch(`servers/${srv.id}/projects/${restrProj.id}`, {
      data: { member_ids: [owner.id, member.id] },
    });
    expect(grantRes.ok(), await grantRes.text()).toBe(true);

    const memberViewGranted = (await (await member.ctx.get(`servers/${srv.id}`)).json()) as {
      projects: Array<{ id: string }>;
      channels: Array<{ id: string }>;
      tasks: Array<{ id: string }>;
    };
    expect(memberViewGranted.projects.some((p) => p.id === restrProj.id)).toBe(true);
    expect(memberViewGranted.channels.some((c) => c.id === restrCh!.id)).toBe(true);
    expect(memberViewGranted.tasks.some((t) => t.id === restrTask.id)).toBe(true);

    const memberSearch = await member.ctx.get(`servers/${srv.id}/channels/${restrCh!.id}/messages?q=alpha`);
    expect(memberSearch.ok()).toBe(true);
    const foundMsgs = (await memberSearch.json()) as Array<{ id: string }>;
    expect(foundMsgs.map((m) => m.id)).toEqual([secretMsg.id]);

    const patchTaskOk = await member.ctx.patch(`servers/${srv.id}/tasks/${restrTask.id}`, {
      data: { status: 'doing' },
    });
    expect(patchTaskOk.ok(), await patchTaskOk.text()).toBe(true);
    expect(((await patchTaskOk.json()) as { status: string }).status).toBe('doing');

    const assignMemberOk = await owner.ctx.post(`servers/${srv.id}/tasks`, {
      data: {
        title: '멤버 담당 작업',
        channel_id: restrCh!.id,
        message_id: secretMsg.id,
        assignee_id: member.id,
        due: null,
        decision: false,
      },
    });
    expect(assignMemberOk.ok(), await assignMemberOk.text()).toBe(true);

    const revokeRes = await owner.ctx.patch(`servers/${srv.id}/projects/${restrProj.id}`, {
      data: { member_ids: [owner.id] },
    });
    expect(revokeRes.ok(), await revokeRes.text()).toBe(true);

    const memberViewRevoked = (await (await member.ctx.get(`servers/${srv.id}`)).json()) as {
      projects: Array<{ id: string }>;
      channels: Array<{ id: string }>;
      tasks: Array<{ id: string }>;
    };
    expect(memberViewRevoked.projects.some((p) => p.id === restrProj.id)).toBe(false);
    expect(memberViewRevoked.channels.some((c) => c.id === restrCh!.id)).toBe(false);
    expect(memberViewRevoked.tasks.some((t) => t.id === restrTask.id)).toBe(false);
    expect((await member.ctx.get(`servers/${srv.id}/channels/${restrCh!.id}/messages`)).ok()).toBe(false);
    expect((await member.ctx.patch(`servers/${srv.id}/tasks/${restrTask.id}`, { data: { status: 'done' } })).ok()).toBe(false);

    const pubProjRes = await owner.ctx.post(`servers/${srv.id}/projects`, {
      data: { name: '공개 프로젝트', visibility: 'server_all', quota: 200 },
    });
    expect(pubProjRes.ok(), await pubProjRes.text()).toBe(true);
    const pubProj = (await pubProjRes.json()) as { id: string };

    const extraChRes = await owner.ctx.post(`servers/${srv.id}/channels`, {
      data: { name: '릴리즈', project_id: pubProj.id },
    });
    expect(extraChRes.ok(), await extraChRes.text()).toBe(true);
    const extraCh = (await extraChRes.json()) as { id: string; project_id: string | null };
    expect(extraCh.project_id).toBe(pubProj.id);

    const dupClientId = randomUUID();
    const m1Res = await member.ctx.post(`servers/${srv.id}/channels/${extraCh.id}/messages`, {
      data: { body: '중복테스트 첫 메시지', client_id: dupClientId },
    });
    expect(m1Res.ok(), await m1Res.text()).toBe(true);
    const m1 = (await m1Res.json()) as { id: string; seq: number };

    const m1DupRes = await member.ctx.post(`servers/${srv.id}/channels/${extraCh.id}/messages`, {
      data: { body: '중복테스트 첫 메시지', client_id: dupClientId },
    });
    expect(m1DupRes.ok(), await m1DupRes.text()).toBe(true);
    const m1Dup = (await m1DupRes.json()) as { id: string; seq: number };
    expect(m1Dup.id).toBe(m1.id);
    expect(m1Dup.seq).toBe(m1.seq);

    const m2Res = await owner.ctx.post(`servers/${srv.id}/channels/${extraCh.id}/messages`, {
      data: { body: '검색대상beta 답장', reply_to: m1.id, client_id: randomUUID() },
    });
    expect(m2Res.ok(), await m2Res.text()).toBe(true);
    const m2 = (await m2Res.json()) as { id: string; seq: number; reply_to: string | null };
    expect(m2.reply_to).toBe(m1.id);
    expect(m2.seq).toBeGreaterThan(m1.seq);

    const allPubMsgs = (await (await member.ctx.get(`servers/${srv.id}/channels/${extraCh.id}/messages`)).json()) as Array<{
      id: string;
      seq: number;
    }>;
    expect(allPubMsgs.map((m) => m.id)).toEqual([m1.id, m2.id]);

    const searchBeta = (await (
      await member.ctx.get(`servers/${srv.id}/channels/${extraCh.id}/messages?q=beta`)
    ).json()) as Array<{ id: string }>;
    expect(searchBeta.map((m) => m.id)).toEqual([m2.id]);

    const readRes = await member.ctx.post(`servers/${srv.id}/channels/${extraCh.id}/read`, {
      data: { seq: m2.seq },
    });
    expect(readRes.ok()).toBe(true);

    const pubTaskRes = await member.ctx.post(`servers/${srv.id}/tasks`, {
      data: {
        title: '릴리즈 확인',
        channel_id: extraCh.id,
        message_id: m2.id,
        assignee_id: member.id,
        due: '2027-01-15',
        decision: false,
      },
    });
    expect(pubTaskRes.ok(), await pubTaskRes.text()).toBe(true);
    const pubTask = (await pubTaskRes.json()) as { id: string };

    const archRes = await owner.ctx.patch(`servers/${srv.id}/projects/${pubProj.id}`, {
      data: { archived: true },
    });
    expect(archRes.ok(), await archRes.text()).toBe(true);
    expect(((await archRes.json()) as { archived: boolean }).archived).toBe(true);

    expect((await member.ctx.get(`servers/${srv.id}/channels/${extraCh.id}/messages`)).ok()).toBe(true);

    expect(
      (await member.ctx.post(`servers/${srv.id}/channels/${extraCh.id}/messages`, {
        data: { body: '보관 후 전송 불가', client_id: randomUUID() },
      })).ok(),
    ).toBe(false);

    expect(
      (await owner.ctx.post(`servers/${srv.id}/channels`, {
        data: { name: '보관채널불가', project_id: pubProj.id },
      })).ok(),
    ).toBe(false);

    expect(
      (await member.ctx.post(`servers/${srv.id}/tasks`, {
        data: {
          title: '보관 작업 불가',
          channel_id: extraCh.id,
          message_id: m2.id,
          assignee_id: null,
          due: null,
          decision: false,
        },
      })).ok(),
    ).toBe(false);

    expect(
      (await member.ctx.patch(`servers/${srv.id}/tasks/${pubTask.id}`, {
        data: { status: 'done' },
      })).ok(),
    ).toBe(false);
  } finally {
    await Promise.all([owner.ctx.dispose(), member.ctx.dispose(), outsider.ctx.dispose()]);
  }
});
