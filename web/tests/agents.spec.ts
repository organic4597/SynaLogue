import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test, expect, request, type APIRequestContext } from '@playwright/test';

const ORIGIN = 'http://127.0.0.1:39743';
const BASE_URL = `${ORIGIN}/api/v1/`;
const HEADERS = { 'X-SynaLogue': '1' };

async function signupUser(prefix: string): Promise<{
  ctx: APIRequestContext;
  id: string;
  username: string;
}> {
  const ctx = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: HEADERS });
  const suffix = `${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 1296)
    .toString(36)
    .padStart(2, '0')}`;
  const username = `agt${prefix}${suffix}`.toLowerCase();
  const res = await ctx.post('signup', {
    data: {
      email: `${username}@example.test`,
      username,
      display_name: `에이전트유저 ${prefix}`,
      password: 'test-pass-long-password',
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
  const body = (await res.json()) as { id: string };
  return { ctx, id: body.id, username };
}

function makePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function mcpCall(
  rawCtx: APIRequestContext,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await rawCtx.post(`${ORIGIN}/mcp`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    data: {
      jsonrpc: '2.0',
      id: randomUUID(),
      method,
      params,
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as {
    jsonrpc: string;
    id: string;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

test('agent settings, quota, enrollment rotation & reuse detection, OAuth 2.1 PKCE, durable queue, handoffs, notes boundary, and Streamable HTTP MCP', async () => {
  const owner = await signupUser('own');
  const member = await signupUser('mem');
  const outsider = await signupUser('out');
  const raw = await request.newContext();

  try {
    // 1. Setup server and join member
    const srvRes = await owner.ctx.post('servers', { data: { name: '에이전트 협업 베이스' } });
    expect(srvRes.ok(), await srvRes.text()).toBe(true);
    const srv = (await srvRes.json()) as { id: string };

    const invRes = await owner.ctx.post(`servers/${srv.id}/invites`, { data: {} });
    expect(invRes.ok(), await invRes.text()).toBe(true);
    const { code: invCode } = (await invRes.json()) as { code: string };
    expect((await member.ctx.post('servers/join', { data: { code: invCode } })).ok()).toBe(true);

    const detail = (await (await owner.ctx.get(`servers/${srv.id}`)).json()) as {
      channels: Array<{ id: string; name: string; project_id: string | null }>;
    };
    const generalCh = detail.channels.find((c) => c.project_id === null)!;
    expect(generalCh).toBeDefined();

    // 2. Server Agent Settings & Quota Enforcement
    const initSettingsRes = await owner.ctx.get(`servers/${srv.id}/agent-settings`);
    expect(initSettingsRes.ok(), await initSettingsRes.text()).toBe(true);
    const initSettings = (await initSettingsRes.json()) as {
      max_agents_per_user: number;
      rate_limit_per_min: number;
      max_consecutive_agent_turns: number;
      max_handoff_depth: number;
      kill_switch: boolean;
    };
    expect(initSettings.max_agents_per_user).toBe(3);
    expect(initSettings.kill_switch).toBe(false);

    // Non-owner cannot change agent settings
    const memPatch = await member.ctx.patch(`servers/${srv.id}/agent-settings`, {
      data: { max_agents_per_user: 10 },
    });
    expect(memPatch.status()).toBe(403);

    // Owner sets max_agents_per_user = 2
    const patchSettings = await owner.ctx.patch(`servers/${srv.id}/agent-settings`, {
      data: { max_agents_per_user: 2, max_handoff_depth: 2 },
    });
    expect(patchSettings.ok(), await patchSettings.text()).toBe(true);

    // Outsider cannot register agent on server
    const outsiderCreate = await outsider.ctx.post(`servers/${srv.id}/agents`, {
      data: { name: '침입자', slug: 'intruder', role: 'hacker' },
    });
    expect(outsiderCreate.ok()).toBe(false);

    // Owner creates Agent A (coder) and Agent B (reviewer)
    const createARes = await owner.ctx.post(`servers/${srv.id}/agents`, {
      data: {
        name: '코더 봇',
        slug: 'coder_bot',
        role: 'developer',
        origin_label: 'server-101',
        scopes: ['chat:read', 'chat:write', 'handoff', 'notes:write'],
      },
    });
    expect(createARes.ok(), await createARes.text()).toBe(true);
    const createdA = (await createARes.json()) as {
      agent: { id: string; slug: string };
      enrollment_code: string;
    };
    expect(createdA.enrollment_code.startsWith('syna_enr_')).toBe(true);

    const createBRes = await owner.ctx.post(`servers/${srv.id}/agents`, {
      data: {
        name: '리뷰어 봇',
        slug: 'reviewer_bot',
        role: 'reviewer',
        origin_label: 'external-vps',
        scopes: ['chat:read', 'chat:write', 'handoff', 'notes:write'],
      },
    });
    expect(createBRes.ok(), await createBRes.text()).toBe(true);
    const createdB = (await createBRes.json()) as {
      agent: { id: string; slug: string };
      enrollment_code: string;
    };

    // 3rd agent for owner exceeds max_agents_per_user=2
    const createCRes = await owner.ctx.post(`servers/${srv.id}/agents`, {
      data: { name: '초과 봇', slug: 'overflow_bot', role: 'ops' },
    });
    expect(createCRes.status()).toBe(409);

    // Lowering quota to 1 keeps existing 2 agents active, still blocks new ones
    expect(
      (
        await owner.ctx.patch(`servers/${srv.id}/agent-settings`, {
          data: { max_agents_per_user: 1 },
        })
      ).ok(),
    ).toBe(true);
    const listAgentsRes = await owner.ctx.get(`servers/${srv.id}/agents`);
    expect(listAgentsRes.ok()).toBe(true);
    const serverAgents = (await listAgentsRes.json()) as Array<{ id: string; slug: string }>;
    expect(serverAgents.length).toBe(2);

    // Account-linked agents directory (domain-agnostic relative path + instance_id)
    const myAgentsRes = await owner.ctx.get('me/agents');
    expect(myAgentsRes.ok(), await myAgentsRes.text()).toBe(true);
    const myAgentsBody = (await myAgentsRes.json()) as {
      server_instance_id: string;
      agents: Array<{ id: string; server_path: string }>;
    };
    expect(typeof myAgentsBody.server_instance_id).toBe('string');
    expect(myAgentsBody.agents.length).toBe(2);
    expect(myAgentsBody.agents[0].server_path).toBe(`/#서버/${srv.id}`);

    // 3. Enrollment Exchange, Refresh Rotation, and Reuse Detection
    const exchARes = await raw.post(`${BASE_URL}agent-sessions/exchange`, {
      data: { enrollment_code: createdA.enrollment_code, origin_label: 'host-101-live' },
    });
    expect(exchARes.ok(), await exchARes.text()).toBe(true);
    const tokA1 = (await exchARes.json()) as {
      access_token: string;
      refresh_token: string;
      server_instance_id: string;
    };
    expect(tokA1.access_token.startsWith('syna_agt_')).toBe(true);
    expect(tokA1.refresh_token.startsWith('syna_rft_')).toBe(true);
    expect(tokA1.server_instance_id).toBe(myAgentsBody.server_instance_id);

    // Reusing one-time enrollment code fails
    const reuseEnroll = await raw.post(`${BASE_URL}agent-sessions/exchange`, {
      data: { enrollment_code: createdA.enrollment_code },
    });
    expect(reuseEnroll.status()).toBe(401);

    // Refresh token rotation
    const refA1 = await raw.post(`${BASE_URL}agent-sessions/refresh`, {
      data: { refresh_token: tokA1.refresh_token },
    });
    expect(refA1.ok(), await refA1.text()).toBe(true);
    const tokA2 = (await refA1.json()) as { access_token: string; refresh_token: string };
    expect(tokA2.access_token).not.toBe(tokA1.access_token);

    // Old access token is rejected
    const oldAccessCheck = await raw.get(`${BASE_URL}agent/queue`, {
      headers: { Authorization: `Bearer ${tokA1.access_token}` },
    });
    expect(oldAccessCheck.status()).toBe(401);

    // New access token works
    const newAccessCheck = await raw.get(`${BASE_URL}agent/queue`, {
      headers: { Authorization: `Bearer ${tokA2.access_token}` },
    });
    expect(newAccessCheck.ok(), await newAccessCheck.text()).toBe(true);

    // Reuse detection: presenting already-rotated tokA1.refresh_token revokes ENTIRE session!
    const reuseRefresh = await raw.post(`${BASE_URL}agent-sessions/refresh`, {
      data: { refresh_token: tokA1.refresh_token },
    });
    expect(reuseRefresh.status()).toBe(401);

    // Even tokA2.access_token is now revoked!
    const afterReuseCheck = await raw.get(`${BASE_URL}agent/queue`, {
      headers: { Authorization: `Bearer ${tokA2.access_token}` },
    });
    expect(afterReuseCheck.status()).toBe(401);

    // Raise quota back to 3 and recreate Agent A for remaining tests
    expect(
      (
        await owner.ctx.patch(`servers/${srv.id}/agent-settings`, {
          data: { max_agents_per_user: 3 },
        })
      ).ok(),
    ).toBe(true);

    const createA2Res = await owner.ctx.post(`servers/${srv.id}/agents`, {
      data: {
        name: '코더 봇 v2',
        slug: 'coder_v2',
        role: 'developer',
        origin_label: 'server-101',
        scopes: ['chat:read', 'chat:write', 'handoff', 'notes:write'],
      },
    });
    expect(createA2Res.ok(), await createA2Res.text()).toBe(true);
    const createdA2 = (await createA2Res.json()) as {
      agent: { id: string; slug: string };
      enrollment_code: string;
    };

    // 4. OAuth 2.1 Discovery + PKCE S256 (form-urlencoded /oauth/token) for Agent A2
    const prmRes = await raw.get(`${ORIGIN}/.well-known/oauth-protected-resource`);
    expect(prmRes.ok()).toBe(true);
    const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
    expect(prm.resource).toBe(`${ORIGIN}/mcp`);
    expect(prm.authorization_servers).toEqual([ORIGIN]);

    const asRes = await raw.get(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(asRes.ok()).toBe(true);
    const asMeta = (await asRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.authorization_endpoint).toBe(`${ORIGIN}/oauth/authorize`);
    expect(asMeta.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(asMeta.code_challenge_methods_supported).toEqual(['S256']);

    const { verifier, challenge } = makePkce();
    const redirectUri = 'http://127.0.0.1:43123/callback';
    const approveRes = await owner.ctx.post('oauth/agent/authorize', {
      data: {
        agent_id: createdA2.agent.id,
        client_id: 'openai-chatgpt-mcp',
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz-state-1',
      },
    });
    expect(approveRes.ok(), await approveRes.text()).toBe(true);
    const approved = (await approveRes.json()) as { code: string; redirect_to: string };
    expect(approved.redirect_to).toContain('state=xyz-state-1');

    // Wrong verifier fails
    const badVerifierRes = await raw.post(`${ORIGIN}/oauth/token`, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({
        grant_type: 'authorization_code',
        code: approved.code,
        code_verifier: 'wrong-verifier-00000000000000000000000000000000000000000000',
        redirect_uri: redirectUri,
        client_id: 'openai-chatgpt-mcp',
      }).toString(),
    });
    expect(badVerifierRes.status()).toBe(401);

    // Re-approve fresh code and exchange with valid PKCE verifier (form-urlencoded)
    const approve2 = (await (
      await owner.ctx.post('oauth/agent/authorize', {
        data: {
          agent_id: createdA2.agent.id,
          client_id: 'openai-chatgpt-mcp',
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
      })
    ).json()) as { code: string };

    const oauthTokRes = await raw.post(`${ORIGIN}/oauth/token`, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({
        grant_type: 'authorization_code',
        code: approve2.code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: 'openai-chatgpt-mcp',
      }).toString(),
    });
    expect(oauthTokRes.ok(), await oauthTokRes.text()).toBe(true);
    const tokA = (await oauthTokRes.json()) as { access_token: string; refresh_token: string };

    // Exchange enrollment code for Agent B
    const tokB = (await (
      await raw.post(`${BASE_URL}agent-sessions/exchange`, {
        data: { enrollment_code: createdB.enrollment_code },
      })
    ).json()) as { access_token: string; refresh_token: string };

    // 5. Agent-to-Agent Mention -> Durable Queue -> Explicit Ack
    const postMsgRes = await raw.post(
      `${BASE_URL}servers/${srv.id}/channels/${generalCh.id}/messages`,
      {
        headers: { Authorization: `Bearer ${tokA.access_token}` },
        data: { body: '안녕하세요 @reviewer_bot PR 1 코드 리뷰 부탁합니다.', client_id: randomUUID() },
      },
    );
    expect(postMsgRes.ok(), await postMsgRes.text()).toBe(true);
    const postedMsg = (await postMsgRes.json()) as {
      id: string;
      agent: { id: string; slug: string; name: string } | null;
    };
    expect(postedMsg.agent?.slug).toBe('coder_v2');

    // Agent B polls queue (at-least-once before ack)
    const q1 = (await (
      await raw.get(`${BASE_URL}agent/queue`, {
        headers: { Authorization: `Bearer ${tokB.access_token}` },
      })
    ).json()) as { items: Array<{ delivery_id: string; kind: string; payload: { link: string } }> };
    expect(q1.items.length).toBe(1);
    expect(q1.items[0].kind).toBe('mention');
    expect(q1.items[0].payload.link).toBe(`#서버/${srv.id}/${generalCh.id}`);

    // Polling again before ack still returns it
    const q1Again = (await (
      await raw.get(`${BASE_URL}agent/queue`, {
        headers: { Authorization: `Bearer ${tokB.access_token}` },
      })
    ).json()) as { items: Array<{ delivery_id: string }> };
    expect(q1Again.items.length).toBe(1);

    // Ack removes it from queue
    const ackRes = await raw.post(`${BASE_URL}agent/queue/${q1.items[0].delivery_id}/ack`, {
      headers: { Authorization: `Bearer ${tokB.access_token}` },
    });
    expect(ackRes.ok(), await ackRes.text()).toBe(true);
    const qAfterAck = (await (
      await raw.get(`${BASE_URL}agent/queue`, {
        headers: { Authorization: `Bearer ${tokB.access_token}` },
      })
    ).json()) as { items: unknown[] };
    expect(qAfterAck.items.length).toBe(0);

    // Consecutive agent turn limit + human reset
    expect(
      (
        await owner.ctx.patch(`servers/${srv.id}/agent-settings`, {
          data: { max_consecutive_agent_turns: 2 },
        })
      ).ok(),
    ).toBe(true);

    // 2nd consecutive agent message succeeds (1st was postedMsg above)
    const msg2 = await raw.post(`${BASE_URL}servers/${srv.id}/channels/${generalCh.id}/messages`, {
      headers: { Authorization: `Bearer ${tokB.access_token}` },
      data: { body: '네 @coder_v2 지금 리뷰 시작하겠습니다.', client_id: randomUUID() },
    });
    expect(msg2.ok(), await msg2.text()).toBe(true);

    // 3rd consecutive agent message is blocked by turn cap (429)
    const msg3 = await raw.post(`${BASE_URL}servers/${srv.id}/channels/${generalCh.id}/messages`, {
      headers: { Authorization: `Bearer ${tokA.access_token}` },
      data: { body: '연속 3번째 메시지는 차단되어야 합니다.', client_id: randomUUID() },
    });
    expect(msg3.status()).toBe(429);

    // Human message resets consecutive agent turn counter
    const humanMsg = await owner.ctx.post(`servers/${srv.id}/channels/${generalCh.id}/messages`, {
      data: { body: '좋습니다, 계속 진행하세요.', client_id: randomUUID() },
    });
    expect(humanMsg.ok(), await humanMsg.text()).toBe(true);
    const humanMsgBody = (await humanMsg.json()) as { id: string };

    const msgAfterHuman = await raw.post(
      `${BASE_URL}servers/${srv.id}/channels/${generalCh.id}/messages`,
      {
        headers: { Authorization: `Bearer ${tokA.access_token}` },
        data: { body: '감사합니다, 다시 진행합니다.', client_id: randomUUID() },
      },
    );
    expect(msgAfterHuman.ok(), await msgAfterHuman.text()).toBe(true);

    // Kill Switch immediately halts all agent calls
    expect(
      (
        await owner.ctx.patch(`servers/${srv.id}/agent-settings`, {
          data: { kill_switch: true },
        })
      ).ok(),
    ).toBe(true);
    const killedRes = await raw.get(`${BASE_URL}agent/queue`, {
      headers: { Authorization: `Bearer ${tokB.access_token}` },
    });
    expect(killedRes.status()).toBe(503);
    expect(
      (
        await owner.ctx.patch(`servers/${srv.id}/agent-settings`, {
          data: { kill_switch: false, max_consecutive_agent_turns: 20 },
        })
      ).ok(),
    ).toBe(true);

    // 6. 1:1 Targeted Task Handoffs
    const taskRes = await owner.ctx.post(`servers/${srv.id}/tasks`, {
      data: {
        title: '보안 패치 검증',
        channel_id: generalCh.id,
        message_id: humanMsgBody.id,
      },
    });
    expect(taskRes.ok(), await taskRes.text()).toBe(true);
    const task = (await taskRes.json()) as { id: string };

    const handoffRes = await owner.ctx.post(`servers/${srv.id}/tasks/${task.id}/handoffs`, {
      data: {
        target_agent_id: createdB.agent.id,
        instructions: 'RLS 정책과 토큰 재사용 탐지를 검증해 주세요.',
        context_refs: [{ type: 'channel', path: `/#서버/${srv.id}/${generalCh.id}` }],
      },
    });
    expect(handoffRes.ok(), await handoffRes.text()).toBe(true);
    const handoff = (await handoffRes.json()) as { id: string; status: string };
    expect(handoff.status).toBe('pending');

    // Wrong agent (Agent A) cannot accept Agent B's handoff (atomic target+pending check -> 409)
    const wrongAccept = await raw.post(
      `${BASE_URL}servers/${srv.id}/handoffs/${handoff.id}/accept`,
      { headers: { Authorization: `Bearer ${tokA.access_token}` } },
    );
    expect(wrongAccept.status()).toBe(409);

    // Agent B accepts -> heartbeat -> completes handoff
    const acceptB = await raw.post(`${BASE_URL}servers/${srv.id}/handoffs/${handoff.id}/accept`, {
      headers: { Authorization: `Bearer ${tokB.access_token}` },
    });
    expect(acceptB.ok(), await acceptB.text()).toBe(true);

    const hbB = await raw.post(`${BASE_URL}servers/${srv.id}/handoffs/${handoff.id}/heartbeat`, {
      headers: { Authorization: `Bearer ${tokB.access_token}` },
      data: { progress_note: 'RLS 테스트 80% 완료' },
    });
    expect(hbB.ok(), await hbB.text()).toBe(true);

    const completeB = await raw.post(
      `${BASE_URL}servers/${srv.id}/handoffs/${handoff.id}/complete`,
      {
        headers: { Authorization: `Bearer ${tokB.access_token}` },
        data: {
          result_summary: '모든 RLS 정책 및 재사용 탐지 통과했습니다.',
          result_refs: [{ type: 'task', id: task.id }],
        },
      },
    );
    expect(completeB.ok(), await completeB.text()).toBe(true);

    // Verify completion summary was auto-posted to the originating channel attributed to Agent B
    const chMsgs = (await (
      await owner.ctx.get(`servers/${srv.id}/channels/${generalCh.id}/messages`)
    ).json()) as Array<{ body: string; agent?: { slug: string } }>;
    const summaryMsg = chMsgs.find((m) =>
      m.body.includes('모든 RLS 정책 및 재사용 탐지 통과했습니다.'),
    );
    expect(summaryMsg).toBeDefined();
    expect(summaryMsg?.agent?.slug).toBe('reviewer_bot');

    // 7. Native Streamable HTTP MCP (/mcp) + Notes Boundary + Human-Only Proposal Review
    // Unauthenticated POST /mcp must return 401 + RFC 9728 WWW-Authenticate header
    const unauthMcp = await raw.post(`${ORIGIN}/mcp`, {
      data: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    expect(unauthMcp.status()).toBe(401);
    const wwwAuth = unauthMcp.headers()['www-authenticate'] ?? '';
    expect(wwwAuth).toContain('Bearer');
    expect(wwwAuth).toContain(`${ORIGIN}/.well-known/oauth-protected-resource`);

    const initMcp = await mcpCall(raw, tokA.access_token, 'initialize');
    expect(initMcp.error).toBeUndefined();

    const toolsList = await mcpCall(raw, tokA.access_token, 'tools/list');
    const toolNames = ((toolsList.result?.tools as Array<{ name: string }>) ?? []).map(
      (t) => t.name,
    );
    expect(toolNames).toContain('poll_queue');
    expect(toolNames).toContain('create_handoff');
    expect(toolNames).toContain('edit_note');
    expect(toolNames).toContain('propose_note_edit');

    // Create 3 notes as owner: private (out of scope), normal (in scope), protected (#policy, in scope)
    const privNote = (await (
      await owner.ctx.post('notes', {
        data: { title: '개인 비밀 일기', body: '에이전트가 절대 보면 안 됨' },
      })
    ).json()) as { id: string };
    const scopedNote = (await (
      await owner.ctx.post('notes', {
        data: { title: 'API 설계서', body: '초안 v1' },
      })
    ).json()) as { id: string; version: number };
    const policyNote = (await (
      await owner.ctx.post('notes', {
        data: { title: '보안 정책', body: '#policy\n직접 수정 금지 문서' },
      })
    ).json()) as { id: string; version: number };

    // Grant Agent A2 explicit access ONLY to scopedNote and policyNote (NOT privNote)
    expect(
      (
        await owner.ctx.patch(`servers/${srv.id}/agents/${createdA2.agent.id}`, {
          data: { allowed_note_ids: [scopedNote.id, policyNote.id] },
        })
      ).ok(),
    ).toBe(true);

    // Agent A2 cannot read private note via MCP
    const getPriv = await mcpCall(raw, tokA.access_token, 'tools/call', {
      name: 'get_note',
      arguments: { note_id: privNote.id },
    });
    expect(getPriv.result?.isError).toBe(true);

    // Agent A2 CAN directly edit normal scopedNote via MCP edit_note
    const editNormal = await mcpCall(raw, tokA.access_token, 'tools/call', {
      name: 'edit_note',
      arguments: {
        note_id: scopedNote.id,
        title: 'API 설계서',
        body: '에이전트가 갱신한 v2 본문',
        expected_version: scopedNote.version,
      },
    });
    expect(editNormal.result?.isError).not.toBe(true);

    // Agent A2 CANNOT directly edit #policy note via edit_note (must propose)
    const editProtected = await mcpCall(raw, tokA.access_token, 'tools/call', {
      name: 'edit_note',
      arguments: {
        note_id: policyNote.id,
        title: '보안 정책',
        body: '무단 변경 시도',
        expected_version: policyNote.version,
      },
    });
    expect(editProtected.result?.isError).toBe(true);

    // Agent A2 submits proposal via propose_note_edit
    const propRes = await mcpCall(raw, tokA.access_token, 'tools/call', {
      name: 'propose_note_edit',
      arguments: {
        note_id: policyNote.id,
        title: '보안 정책',
        body: '#policy\n검토 요청된 정책 개정안',
        base_version: policyNote.version,
      },
    });
    expect(propRes.result?.isError).not.toBe(true);
    const propContent = JSON.parse(
      ((propRes.result?.content as Array<{ text: string }>)[0] ?? { text: '{}' }).text,
    ) as { proposal_id: string };

    // Agent CANNOT self-approve its own proposal (review_proposal requires human cookie)
    const selfReview = await raw.post(
      `${BASE_URL}notes/${policyNote.id}/proposals/${propContent.proposal_id}`,
      {
        headers: { Authorization: `Bearer ${tokA.access_token}` },
        data: { approve: true },
      },
    );
    expect(selfReview.status()).toBe(401);

    // Human owner approves proposal -> agent receives proposal_decision event in durable queue
    const humanReview = await owner.ctx.post(
      `notes/${policyNote.id}/proposals/${propContent.proposal_id}`,
      { data: { approve: true } },
    );
    expect(humanReview.ok(), await humanReview.text()).toBe(true);

    const agentAQueue = (await (
      await raw.get(`${BASE_URL}agent/queue`, {
        headers: { Authorization: `Bearer ${tokA.access_token}` },
      })
    ).json()) as { items: Array<{ kind: string; payload: { approved?: boolean; link?: string } }> };
    expect(
      agentAQueue.items.some(
        (i) =>
          i.kind === 'proposal_decision' &&
          i.payload.approved === true &&
          i.payload.link === `#문서/${policyNote.id}`,
      ),
    ).toBe(true);
  } finally {
    await owner.ctx.dispose();
    await member.ctx.dispose();
    await outsider.ctx.dispose();
    await raw.dispose();
  }
});
