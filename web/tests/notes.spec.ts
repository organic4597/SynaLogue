import crypto from 'node:crypto';
import {
  test,
  expect,
  request,
  type APIRequestContext,
  type APIResponse,
} from '@playwright/test';

const BASE_URL = 'http://127.0.0.1:39743';
const API = '/api/v1';
const PASSWORD = 'test-pass-long-password';
const INVITE = 'dev-only';

interface Note {
  id: string;
  title: string;
  body: string;
  version: number;
  trashed: boolean;
  owner: boolean;
  approval_required: boolean;
  can_edit: boolean;
}

interface NoteVersion {
  version: number;
  title: string;
  body: string;
}

interface EditLease {
  id: string;
  fencing: number;
  version: number;
}

interface NoteShare {
  user_id: string;
  username: string;
  edit: boolean;
}

interface NoteProposal {
  id: string;
  title: string;
  body: string;
  version: number;
  mine: boolean;
}

interface Draft {
  target: string;
  body: string;
}

interface SignupResponse {
  id: string;
}

interface TestUser {
  id: string;
  username: string;
  email: string;
  displayName: string;
  ctx: APIRequestContext;
}

function uniqueTag(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

function stripBomAndNormalizeNewlines(value: string): string {
  return value.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function expectTextPreservedOrNormalized(actual: string, raw: string): void {
  const normalized = stripBomAndNormalizeNewlines(raw);
  expect(
    actual === normalized || actual === raw,
    `expected text to match normalized or raw form.\nactual: ${JSON.stringify(actual)}\nnormalized: ${JSON.stringify(normalized)}\nraw: ${JSON.stringify(raw)}`
  ).toBe(true);
}

function leaseHeader(lease: Pick<EditLease, 'id' | 'fencing'>): string {
  return `${lease.id}:${lease.fencing}`;
}

async function newApiContext(): Promise<APIRequestContext> {
  return request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: {
      'X-SynaLogue': '1',
    },
  });
}

async function readBodyText(res: APIResponse): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

async function parseJson<T>(res: APIResponse): Promise<T> {
  const text = await readBodyText(res);
  expect(
    res.ok(),
    `expected 2xx response, got ${res.status()} ${res.url()} body=${text}`
  ).toBe(true);
  expect(text.trim().length, `expected JSON body from ${res.url()}`).toBeGreaterThan(0);
  return JSON.parse(text) as T;
}

async function parseOptionalJson<T>(res: APIResponse): Promise<T | null> {
  const text = await readBodyText(res);
  if (!text.trim()) {
    return null;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function expectStatusIn(
  res: APIResponse,
  allowed: readonly number[],
  context = ''
): Promise<string> {
  const text = await readBodyText(res);
  expect(
    allowed.includes(res.status()),
    `${context ? `${context}: ` : ''}expected status in [${allowed.join(', ')}], got ${res.status()} for ${res.url()} body=${text}`
  ).toBe(true);
  return text;
}

async function expectClientError(res: APIResponse, context = ''): Promise<string> {
  const text = await readBodyText(res);
  expect(
    res.status() >= 400 && res.status() < 500,
    `${context ? `${context}: ` : ''}expected 4xx status, got ${res.status()} for ${res.url()} body=${text}`
  ).toBe(true);
  return text;
}

function expectNoteShape(note: Note): void {
  expect(typeof note.id).toBe('string');
  expect(note.id.length).toBeGreaterThan(0);
  expect(typeof note.title).toBe('string');
  expect(typeof note.body).toBe('string');
  expect(typeof note.version).toBe('number');
  expect(Number.isInteger(note.version)).toBe(true);
  expect(note.version).toBeGreaterThanOrEqual(1);
  expect(typeof note.trashed).toBe('boolean');
  expect(typeof note.owner).toBe('boolean');
  expect(typeof note.approval_required).toBe('boolean');
  expect(typeof note.can_edit).toBe('boolean');
}

function expectLeaseShape(lease: EditLease): void {
  expect(typeof lease.id).toBe('string');
  expect(lease.id.length).toBeGreaterThan(0);
  expect(typeof lease.fencing).toBe('number');
  expect(Number.isInteger(lease.fencing)).toBe(true);
  expect(lease.fencing).toBeGreaterThanOrEqual(1);
  expect(typeof lease.version).toBe('number');
  expect(Number.isInteger(lease.version)).toBe(true);
  expect(lease.version).toBeGreaterThanOrEqual(1);
}

function expectProposalShape(proposal: NoteProposal): void {
  expect(typeof proposal.id).toBe('string');
  expect(proposal.id.length).toBeGreaterThan(0);
  expect(typeof proposal.title).toBe('string');
  expect(typeof proposal.body).toBe('string');
  expect(typeof proposal.version).toBe('number');
  expect(Number.isInteger(proposal.version)).toBe(true);
  expect(proposal.version).toBeGreaterThanOrEqual(1);
  expect(typeof proposal.mine).toBe('boolean');
}

async function signupUser(
  prefix: string,
  displayName: string,
  runId: string
): Promise<TestUser> {
  const ctx = await newApiContext();
  const username = `${prefix}${runId}`.toLowerCase();
  const email = `${username}@example.test`;
  const res = await ctx.post(`${API}/signup`, {
    data: {
      email,
      username,
      display_name: displayName,
      password: PASSWORD,
      invite: INVITE,
    },
  });
  const body = await parseJson<SignupResponse>(res);
  expect(typeof body.id).toBe('string');
  expect(body.id.length).toBeGreaterThan(0);
  return {
    id: body.id,
    username,
    email,
    displayName,
    ctx,
  };
}

async function listNotes(ctx: APIRequestContext, q?: string): Promise<Note[]> {
  const url =
    q === undefined
      ? `${API}/notes`
      : `${API}/notes?q=${encodeURIComponent(q)}`;
  const res = await ctx.get(url);
  const notes = await parseJson<Note[]>(res);
  expect(Array.isArray(notes)).toBe(true);
  for (const note of notes) {
    expectNoteShape(note);
  }
  return notes;
}

async function findNote(
  ctx: APIRequestContext,
  noteId: string,
  q?: string
): Promise<Note | undefined> {
  const notes = await listNotes(ctx, q);
  return notes.find((n) => n.id === noteId);
}

async function createNote(
  ctx: APIRequestContext,
  payload: { title: string; body: string; approval_required: boolean }
): Promise<Note> {
  const res = await ctx.post(`${API}/notes`, { data: payload });
  const note = await parseJson<Note>(res);
  expectNoteShape(note);
  return note;
}

async function acquireLease(
  ctx: APIRequestContext,
  noteId: string
): Promise<EditLease> {
  const res = await ctx.post(`${API}/notes/${noteId}/edit-leases`, {
    data: {},
  });
  const lease = await parseJson<EditLease>(res);
  expectLeaseShape(lease);
  return lease;
}

async function renewLease(
  ctx: APIRequestContext,
  noteId: string,
  lease: Pick<EditLease, 'id' | 'fencing'>
): Promise<APIResponse> {
  return ctx.patch(`${API}/notes/${noteId}/edit-leases/${lease.id}`, {
    headers: {
      'X-Edit-Lease': leaseHeader(lease),
    },
    data: {},
  });
}

async function releaseLease(
  ctx: APIRequestContext,
  noteId: string,
  lease: Pick<EditLease, 'id' | 'fencing'>
): Promise<APIResponse> {
  return ctx.delete(`${API}/notes/${noteId}/edit-leases/${lease.id}`, {
    headers: {
      'X-Edit-Lease': leaseHeader(lease),
    },
  });
}

async function releaseLeaseIfHeld(
  ctx: APIRequestContext,
  noteId: string,
  lease: Pick<EditLease, 'id' | 'fencing'>
): Promise<void> {
  const res = await releaseLease(ctx, noteId, lease);
  expect(
    res.ok() || [404, 409, 410].includes(res.status()),
    `unexpected status releasing lease: ${res.status()}`
  ).toBe(true);
}

async function putNoteRaw(
  ctx: APIRequestContext,
  noteId: string,
  payload: { title: string; body: string },
  headers: Record<string, string>
): Promise<APIResponse> {
  return ctx.put(`${API}/notes/${noteId}`, {
    headers,
    data: payload,
  });
}

async function updateNote(
  ctx: APIRequestContext,
  noteId: string,
  version: number,
  lease: Pick<EditLease, 'id' | 'fencing'>,
  payload: { title: string; body: string },
  idempotencyKey = crypto.randomUUID()
): Promise<Note> {
  const res = await putNoteRaw(ctx, noteId, payload, {
    'If-Match': String(version),
    'X-Edit-Lease': leaseHeader(lease),
    'Idempotency-Key': idempotencyKey,
  });
  const updated = await parseJson<Note>(res);
  expectNoteShape(updated);
  return updated;
}

async function editNoteEndToEnd(
  ctx: APIRequestContext,
  noteId: string,
  expectedVersion: number,
  payload: { title: string; body: string }
): Promise<Note> {
  const lease = await acquireLease(ctx, noteId);
  expect(lease.version).toBe(expectedVersion);
  try {
    return await updateNote(ctx, noteId, lease.version, lease, payload);
  } finally {
    await releaseLeaseIfHeld(ctx, noteId, lease);
  }
}

async function listVersions(
  ctx: APIRequestContext,
  noteId: string
): Promise<NoteVersion[]> {
  const res = await ctx.get(`${API}/notes/${noteId}/versions`);
  const versions = await parseJson<NoteVersion[]>(res);
  expect(Array.isArray(versions)).toBe(true);
  for (const v of versions) {
    expect(typeof v.version).toBe('number');
    expect(Number.isInteger(v.version)).toBe(true);
    expect(typeof v.title).toBe('string');
    expect(typeof v.body).toBe('string');
  }
  return versions;
}

async function setTrashed(
  ctx: APIRequestContext,
  noteId: string,
  trashed: boolean
): Promise<APIResponse> {
  return ctx.post(`${API}/notes/${noteId}/trash`, {
    data: { trashed },
  });
}

async function upsertShare(
  ctx: APIRequestContext,
  noteId: string,
  payload: { username: string; edit: boolean; hours?: number | null }
): Promise<APIResponse> {
  return ctx.post(`${API}/notes/${noteId}/shares`, {
    data: payload,
  });
}

async function listShares(
  ctx: APIRequestContext,
  noteId: string
): Promise<NoteShare[]> {
  const res = await ctx.get(`${API}/notes/${noteId}/shares`);
  const shares = await parseJson<NoteShare[]>(res);
  expect(Array.isArray(shares)).toBe(true);
  for (const s of shares) {
    expect(typeof s.user_id).toBe('string');
    expect(s.user_id.length).toBeGreaterThan(0);
    expect(typeof s.username).toBe('string');
    expect(typeof s.edit).toBe('boolean');
  }
  return shares;
}

async function revokeShare(
  ctx: APIRequestContext,
  noteId: string,
  userId: string
): Promise<APIResponse> {
  return ctx.delete(`${API}/notes/${noteId}/shares/${userId}`);
}

async function listProposals(
  ctx: APIRequestContext,
  noteId: string
): Promise<NoteProposal[]> {
  const res = await ctx.get(`${API}/notes/${noteId}/proposals`);
  const proposals = await parseJson<NoteProposal[]>(res);
  expect(Array.isArray(proposals)).toBe(true);
  for (const p of proposals) {
    expectProposalShape(p);
  }
  return proposals;
}

async function submitProposal(
  ctx: APIRequestContext,
  noteId: string,
  payload: { title: string; body: string; version: number }
): Promise<APIResponse> {
  return ctx.post(`${API}/notes/${noteId}/proposals`, {
    data: payload,
  });
}

async function decideProposal(
  ctx: APIRequestContext,
  noteId: string,
  proposalId: string,
  approve: boolean
): Promise<APIResponse> {
  return ctx.post(`${API}/notes/${noteId}/proposals/${proposalId}`, {
    data: { approve },
  });
}

async function listDrafts(ctx: APIRequestContext): Promise<Draft[]> {
  const res = await ctx.get(`${API}/drafts`);
  const drafts = await parseJson<Draft[]>(res);
  expect(Array.isArray(drafts)).toBe(true);
  for (const d of drafts) {
    expect(typeof d.target).toBe('string');
    expect(typeof d.body).toBe('string');
  }
  return drafts;
}

async function putDraft(
  ctx: APIRequestContext,
  target: string,
  body: string
): Promise<APIResponse> {
  return ctx.put(`${API}/drafts`, {
    data: { target, body },
  });
}

test.describe('SynaLogue Notes API Integration', () => {
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;

  test.beforeAll(async () => {
    const runId = crypto.randomBytes(4).toString('hex');
    alice = await signupUser('alice', '앨리스', runId);
    bob = await signupUser('bob', '밥', runId);
    carol = await signupUser('carol', '캐롤', runId);

    expect(new Set([alice.id, bob.id, carol.id]).size).toBe(3);
    expect(new Set([alice.username, bob.username, carol.username]).size).toBe(3);
  });

  test.afterAll(async () => {
    await Promise.all([
      alice?.ctx.dispose(),
      bob?.ctx.dispose(),
      carol?.ctx.dispose(),
    ]);
  });

  test('auth enforcement, note creation, search (?q=), and owner-only trash/restore', async () => {
    const anon = await newApiContext();
    try {
      await expectStatusIn(await anon.get(`${API}/notes`), [401, 403], 'anon GET /notes');
      await expectStatusIn(
        await anon.post(`${API}/notes`, {
          data: { title: '익명', body: '거부되어야 함', approval_required: false },
        }),
        [401, 403],
        'anon POST /notes'
      );
      await expectStatusIn(await anon.get(`${API}/drafts`), [401, 403], 'anon GET /drafts');
      await expectStatusIn(
        await anon.put(`${API}/drafts`, {
          data: { target: 'anon-target', body: 'blocked' },
        }),
        [401, 403],
        'anon PUT /drafts'
      );
    } finally {
      await anon.dispose();
    }

    const titleToken = uniqueTag('searchtitle');
    const bodyToken = uniqueTag('searchbody');
    const otherToken = uniqueTag('otherdoc');

    const created = await createNote(alice.ctx, {
      title: `회의록 ${titleToken}`,
      body: `핵심 안건 정리 ${bodyToken}\n- 액션 아이템`,
      approval_required: false,
    });
    expect(created.title).toBe(`회의록 ${titleToken}`);
    expect(created.body).toBe(`핵심 안건 정리 ${bodyToken}\n- 액션 아이템`);
    expect(created.version).toBe(1);
    expect(created.trashed).toBe(false);
    expect(created.owner).toBe(true);
    expect(created.approval_required).toBe(false);
    expect(created.can_edit).toBe(true);

    const otherNote = await createNote(alice.ctx, {
      title: `별도 문서 ${otherToken}`,
      body: '검색어와 무관한 일반 텍스트',
      approval_required: false,
    });

    const allDefault = await listNotes(alice.ctx);
    expect(allDefault.some((n) => n.id === created.id)).toBe(true);
    expect(allDefault.some((n) => n.id === otherNote.id)).toBe(true);

    const allEmptyQuery = await listNotes(alice.ctx, '');
    expect(allEmptyQuery.some((n) => n.id === created.id)).toBe(true);
    expect(allEmptyQuery.some((n) => n.id === otherNote.id)).toBe(true);

    const byTitle = await listNotes(alice.ctx, titleToken);
    expect(byTitle.map((n) => n.id)).toContain(created.id);
    expect(byTitle.map((n) => n.id)).not.toContain(otherNote.id);

    const byBody = await listNotes(alice.ctx, bodyToken);
    expect(byBody.map((n) => n.id)).toContain(created.id);
    expect(byBody.map((n) => n.id)).not.toContain(otherNote.id);

    const byKorean = await listNotes(alice.ctx, '핵심 안건 정리');
    expect(byKorean.map((n) => n.id)).toContain(created.id);

    const unmatched = await listNotes(alice.ctx, uniqueTag('nomatch'));
    expect(unmatched).toHaveLength(0);

    // Share with edit permission to verify non-owners still cannot trash.
    const shareRes = await upsertShare(alice.ctx, created.id, {
      username: bob.username,
      edit: true,
      hours: null,
    });
    expect(shareRes.ok()).toBe(true);

    await expectStatusIn(
      await setTrashed(bob.ctx, created.id, true),
      [403, 404],
      'shared editor trash denied'
    );
    await expectStatusIn(
      await setTrashed(carol.ctx, created.id, true),
      [403, 404],
      'outsider trash denied'
    );

    // Owner moves note to trash; GET /notes still includes trashed notes.
    const trashRes = await setTrashed(alice.ctx, created.id, true);
    expect(trashRes.ok()).toBe(true);

    const trashedView = await findNote(alice.ctx, created.id);
    expect(trashedView).toBeDefined();
    expect(trashedView?.trashed).toBe(true);
    expect(trashedView?.title).toBe(created.title);
    expect(trashedView?.body).toBe(created.body);

    const trashedSearch = await listNotes(alice.ctx, titleToken);
    expect(trashedSearch.some((n) => n.id === created.id && n.trashed === true)).toBe(true);

    // Non-owner cannot restore either.
    await expectStatusIn(
      await setTrashed(bob.ctx, created.id, false),
      [403, 404],
      'shared editor restore denied'
    );

    // Owner restores from trash.
    const restoreRes = await setTrashed(alice.ctx, created.id, false);
    expect(restoreRes.ok()).toBe(true);

    const restoredView = await findNote(alice.ctx, created.id);
    expect(restoredView).toBeDefined();
    expect(restoredView?.trashed).toBe(false);
    expect(restoredView?.version).toBe(created.version);
    expect(restoredView?.body).toBe(created.body);
  });

  test('markdown with UTF-8 BOM and CRLF round-trips cleanly across notes, search, versions, and drafts', async () => {
    const marker = uniqueTag('bomcrlf');
    const rawTitle = `\uFEFF설계 문서 ${marker}`;
    const rawBodyV1 = [
      '\uFEFF# 아키텍처 개요',
      '',
      `식별자: **${marker}**`,
      '',
      '## 체크리스트',
      '- [x] UTF-8 BOM 처리',
      '- [ ] CRLF 개행 검증',
      '',
      '```sql',
      'SELECT id, title FROM app.notes WHERE version > 0;',
      '```',
      '',
      '| 항목 | 상태 |',
      '| --- | --- |',
      '| 마크다운 | 정상 |',
      '',
      '> 인용문 & 원문 태그 <script>alert("xss")</script>',
      '',
    ].join('\r\n');

    const created = await createNote(alice.ctx, {
      title: rawTitle,
      body: rawBodyV1,
      approval_required: false,
    });

    expectTextPreservedOrNormalized(created.title, rawTitle);
    expectTextPreservedOrNormalized(created.body, rawBodyV1);
    expect(created.body).toContain('# 아키텍처 개요');
    expect(created.body).toContain('```sql');
    expect(created.body).toContain('<script>alert("xss")</script>');

    const fetched = await findNote(alice.ctx, created.id);
    expect(fetched).toBeDefined();
    expect(fetched?.title).toBe(created.title);
    expect(fetched?.body).toBe(created.body);

    const searchByMarker = await listNotes(alice.ctx, marker);
    expect(searchByMarker.some((n) => n.id === created.id)).toBe(true);

    const searchByHeading = await listNotes(alice.ctx, '아키텍처 개요');
    expect(searchByHeading.some((n) => n.id === created.id)).toBe(true);

    // Update note with a second BOM + CRLF markdown payload.
    const rawTitleV2 = `\uFEFF설계 문서 개정 ${marker}`;
    const rawBodyV2 = [
      '\uFEFF# 아키텍처 v2',
      '',
      '## 변경 사항',
      '1. 첫 번째 줄',
      '2. 두 번째 줄\t탭 포함',
      '',
      '```ts',
      'const ok = true && 1 < 2;',
      '```',
    ].join('\r\n');

    const updated = await editNoteEndToEnd(alice.ctx, created.id, 1, {
      title: rawTitleV2,
      body: rawBodyV2,
    });
    expect(updated.version).toBe(2);
    expectTextPreservedOrNormalized(updated.title, rawTitleV2);
    expectTextPreservedOrNormalized(updated.body, rawBodyV2);

    const versions = await listVersions(alice.ctx, created.id);
    expect(versions).toHaveLength(2);
    expect(versions[0].version).toBe(2);
    expect(versions[0].title).toBe(updated.title);
    expect(versions[0].body).toBe(updated.body);
    expect(versions[1].version).toBe(1);
    expect(versions[1].title).toBe(created.title);
    expect(versions[1].body).toBe(created.body);

    // BOM + CRLF in drafts.
    const draftTarget = `bom-draft-${marker}`;
    const rawDraftBody = '\uFEFF## 임시 초안\r\n- 첫째\r\n- 둘째\r\n';
    const putDraftRes = await putDraft(alice.ctx, draftTarget, rawDraftBody);
    expect(putDraftRes.ok()).toBe(true);

    const drafts = await listDrafts(alice.ctx);
    const savedDraft = drafts.find((d) => d.target === draftTarget);
    expect(savedDraft).toBeDefined();
    if (savedDraft) {
      expectTextPreservedOrNormalized(savedDraft.body, rawDraftBody);
    }

    // Clean up draft.
    expect((await putDraft(alice.ctx, draftTarget, '')).ok()).toBe(true);
  });

  test('multi-tab edit lease contention, fencing tokens, heartbeat, release, and preconditions', async () => {
    const note = await createNote(alice.ctx, {
      title: `잠금 테스트 ${uniqueTag('lock')}`,
      body: '초기 본문 v1',
      approval_required: false,
    });

    // PUT without lease or If-Match must be rejected.
    await expectClientError(
      await putNoteRaw(
        alice.ctx,
        note.id,
        { title: '무단 수정', body: '리스 없음' },
        {
          'If-Match': '1',
          'Idempotency-Key': crypto.randomUUID(),
        }
      ),
      'PUT without X-Edit-Lease'
    );

    await expectClientError(
      await putNoteRaw(
        alice.ctx,
        note.id,
        { title: '잘못된 리스', body: '형식 오류' },
        {
          'If-Match': '1',
          'X-Edit-Lease': 'not-a-valid-lease',
          'Idempotency-Key': crypto.randomUUID(),
        }
      ),
      'PUT with malformed X-Edit-Lease'
    );

    // Tab 1 acquires Lease 1.
    const lease1 = await acquireLease(alice.ctx, note.id);
    expect(lease1.version).toBe(1);

    // Heartbeat succeeds with valid header.
    const renewOk = await renewLease(alice.ctx, note.id, lease1);
    expect(renewOk.ok()).toBe(true);

    // Heartbeat fails with wrong fencing token or missing header.
    await expectClientError(
      await renewLease(alice.ctx, note.id, {
        id: lease1.id,
        fencing: lease1.fencing + 1,
      }),
      'PATCH lease with future fencing'
    );
    await expectClientError(
      await renewLease(alice.ctx, note.id, {
        id: lease1.id,
        fencing: Math.max(0, lease1.fencing - 1),
      }),
      'PATCH lease with stale fencing'
    );
    await expectClientError(
      await alice.ctx.patch(`${API}/notes/${note.id}/edit-leases/${lease1.id}`, {
        data: {},
      }),
      'PATCH lease without X-Edit-Lease'
    );

    // DELETE with wrong fencing must fail and leave lease1 active.
    await expectClientError(
      await releaseLease(alice.ctx, note.id, {
        id: lease1.id,
        fencing: lease1.fencing + 99,
      }),
      'DELETE lease with wrong fencing'
    );
    expect((await renewLease(alice.ctx, note.id, lease1)).ok()).toBe(true);

    // PUT with missing If-Match or wrong If-Match must fail even with valid lease.
    await expectClientError(
      await putNoteRaw(
        alice.ctx,
        note.id,
        { title: note.title, body: 'If-Match 누락' },
        {
          'X-Edit-Lease': leaseHeader(lease1),
          'Idempotency-Key': crypto.randomUUID(),
        }
      ),
      'PUT without If-Match'
    );
    await expectStatusIn(
      await putNoteRaw(
        alice.ctx,
        note.id,
        { title: note.title, body: 'If-Match 불일치' },
        {
          'If-Match': '99',
          'X-Edit-Lease': leaseHeader(lease1),
          'Idempotency-Key': crypto.randomUUID(),
        }
      ),
      [400, 409, 412],
      'PUT with mismatched If-Match'
    );

    // Multi-tab contention: Tab 2 attempts to acquire a lease while Tab 1 holds lease1.
    const tab2Res = await alice.ctx.post(`${API}/notes/${note.id}/edit-leases`, {
      data: {},
    });

    if (!tab2Res.ok()) {
      // Exclusive lock design: Tab 2 is blocked until Tab 1 finishes and releases.
      await expectStatusIn(tab2Res, [409, 423], 'Tab 2 blocked while Tab 1 holds lease');

      // Tab 1 can still save using lease1.
      const v2 = await updateNote(alice.ctx, note.id, 1, lease1, {
        title: `${note.title} v2`,
        body: '탭1 정상 저장',
      });
      expect(v2.version).toBe(2);

      await releaseLeaseIfHeld(alice.ctx, note.id, lease1);

      // Using released lease1 must now fail.
      await expectClientError(
        await renewLease(alice.ctx, note.id, lease1),
        'PATCH released lease1'
      );
      await expectClientError(
        await putNoteRaw(
          alice.ctx,
          note.id,
          { title: '해제된 리스', body: '차단되어야 함' },
          {
            'If-Match': '2',
            'X-Edit-Lease': leaseHeader(lease1),
            'Idempotency-Key': crypto.randomUUID(),
          }
        ),
        'PUT with released lease1'
      );

      // Now Tab 2 acquires a fresh lease and saves v3.
      const lease2 = await acquireLease(alice.ctx, note.id);
      expect(lease2.version).toBe(2);
      const v3 = await updateNote(alice.ctx, note.id, 2, lease2, {
        title: `${note.title} v3`,
        body: '탭2 정상 저장',
      });
      expect(v3.version).toBe(3);
      await releaseLeaseIfHeld(alice.ctx, note.id, lease2);
    } else {
      // Fencing takeover design: Tab 2 supersedes Tab 1; Tab 1 MUST be fenced out.
      const lease2 = await parseJson<EditLease>(tab2Res);
      expectLeaseShape(lease2);
      expect(lease2.fencing > lease1.fencing || lease2.id !== lease1.id).toBe(true);

      await expectClientError(
        await putNoteRaw(
          alice.ctx,
          note.id,
          { title: '구버전 탭1', body: '펜싱 차단' },
          {
            'If-Match': String(lease1.version),
            'X-Edit-Lease': leaseHeader(lease1),
            'Idempotency-Key': crypto.randomUUID(),
          }
        ),
        'fenced-out Tab 1 PUT must fail'
      );

      const v2 = await updateNote(alice.ctx, note.id, lease2.version, lease2, {
        title: `${note.title} v2`,
        body: '탭2 인수 저장',
      });
      expect(v2.version).toBe(2);
      await releaseLeaseIfHeld(alice.ctx, note.id, lease2);
    }

    // Cross-user lock contention: share editable note with bob.
    const currentBeforeShare = await findNote(alice.ctx, note.id);
    expect(currentBeforeShare).toBeDefined();
    const curVer = currentBeforeShare!.version;

    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: bob.username,
          edit: true,
          hours: null,
        })
      ).ok()
    ).toBe(true);

    const aliceLease = await acquireLease(alice.ctx, note.id);
    expect(aliceLease.version).toBe(curVer);

    // Bob cannot hijack, renew, or delete Alice's active lease.
    await expectClientError(
      await renewLease(bob.ctx, note.id, aliceLease),
      'bob cannot PATCH alice lease'
    );
    await expectClientError(
      await releaseLease(bob.ctx, note.id, aliceLease),
      'bob cannot DELETE alice lease'
    );
    await expectClientError(
      await putNoteRaw(
        bob.ctx,
        note.id,
        { title: '타인 리스 도용', body: '차단' },
        {
          'If-Match': String(curVer),
          'X-Edit-Lease': leaseHeader(aliceLease),
          'Idempotency-Key': crypto.randomUUID(),
        }
      ),
      'bob cannot PUT using alice lease'
    );

    const bobLeaseAttempt = await bob.ctx.post(`${API}/notes/${note.id}/edit-leases`, {
      data: {},
    });
    if (!bobLeaseAttempt.ok()) {
      await expectStatusIn(
        bobLeaseAttempt,
        [409, 423],
        'bob blocked while alice holds lease'
      );
      expect((await releaseLease(alice.ctx, note.id, aliceLease)).ok()).toBe(true);

      const bobLease = await acquireLease(bob.ctx, note.id);
      const bobSaved = await updateNote(bob.ctx, note.id, bobLease.version, bobLease, {
        title: `${note.title} bob`,
        body: '앨리스 해제 후 밥 저장',
      });
      expect(bobSaved.version).toBe(curVer + 1);
      await releaseLeaseIfHeld(bob.ctx, note.id, bobLease);
    } else {
      // If takeover is allowed across users, alice's old lease must be fenced out.
      const bobLease = await parseJson<EditLease>(bobLeaseAttempt);
      expectLeaseShape(bobLease);
      await expectClientError(
        await putNoteRaw(
          alice.ctx,
          note.id,
          { title: '펜싱된 앨리스', body: '차단' },
          {
            'If-Match': String(curVer),
            'X-Edit-Lease': leaseHeader(aliceLease),
            'Idempotency-Key': crypto.randomUUID(),
          }
        ),
        'alice lease fenced out after bob takeover'
      );
      const bobSaved = await updateNote(bob.ctx, note.id, bobLease.version, bobLease, {
        title: `${note.title} bob`,
        body: '밥 인수 저장',
      });
      expect(bobSaved.version).toBe(curVer + 1);
      await releaseLeaseIfHeld(bob.ctx, note.id, bobLease);
    }
  });

  test('PUT retry idempotency replays exact result, blocks payload mismatch, and isolates keys across users', async () => {
    const note = await createNote(alice.ctx, {
      title: `멱등성 노트 ${uniqueTag('idem')}`,
      body: '버전 1 원문',
      approval_required: false,
    });

    const lease1 = await acquireLease(alice.ctx, note.id);
    const key1 = crypto.randomUUID();
    const payloadV2 = {
      title: `${note.title} - v2`,
      body: '버전 2 본문 (멱등성 기준)',
    };

    const first = await updateNote(
      alice.ctx,
      note.id,
      1,
      lease1,
      payloadV2,
      key1
    );
    expect(first.version).toBe(2);
    expect(first.title).toBe(payloadV2.title);
    expect(first.body).toBe(payloadV2.body);

    // Exact network retry #1 and #2 with the SAME Idempotency-Key and original If-Match: '1'.
    const retry1 = await updateNote(
      alice.ctx,
      note.id,
      1,
      lease1,
      payloadV2,
      key1
    );
    expect(retry1.id).toBe(note.id);
    expect(retry1.version).toBe(2);
    expect(retry1.title).toBe(payloadV2.title);
    expect(retry1.body).toBe(payloadV2.body);

    const retry2 = await updateNote(
      alice.ctx,
      note.id,
      1,
      lease1,
      payloadV2,
      key1
    );
    expect(retry2.version).toBe(2);
    expect(retry2.body).toBe(payloadV2.body);

    // Must not have created duplicate versions.
    const versionsAfterRetry = await listVersions(alice.ctx, note.id);
    expect(versionsAfterRetry.map((v) => v.version)).toEqual([2, 1]);

    // Reusing key1 with a DIFFERENT payload must never apply the mutated payload.
    const mutatedRes = await putNoteRaw(
      alice.ctx,
      note.id,
      {
        title: `${note.title} - mutated`,
        body: '변조된 본문은 저장되면 안 됨',
      },
      {
        'If-Match': '1',
        'X-Edit-Lease': leaseHeader(lease1),
        'Idempotency-Key': key1,
      }
    );
    if (mutatedRes.ok()) {
      const replayed = await parseJson<Note>(mutatedRes);
      expect(replayed.version).toBe(2);
      expect(replayed.body).toBe(payloadV2.body);
      expect(replayed.title).toBe(payloadV2.title);
    } else {
      await expectStatusIn(
        mutatedRes,
        [400, 409, 412, 422],
        'idempotency key reused with different payload'
      );
    }

    const afterMutatedCheck = await findNote(alice.ctx, note.id);
    expect(afterMutatedCheck?.version).toBe(2);
    expect(afterMutatedCheck?.body).toBe(payloadV2.body);

    // A NEW idempotency key with STALE If-Match: '1' must fail.
    await releaseLeaseIfHeld(alice.ctx, note.id, lease1);
    const lease2 = await acquireLease(alice.ctx, note.id);
    expect(lease2.version).toBe(2);

    await expectStatusIn(
      await putNoteRaw(
        alice.ctx,
        note.id,
        { title: '구버전 덮어쓰기', body: '실패해야 함' },
        {
          'If-Match': '1',
          'X-Edit-Lease': leaseHeader(lease2),
          'Idempotency-Key': crypto.randomUUID(),
        }
      ),
      [409, 412],
      'new idempotency key with stale If-Match'
    );

    // A new idempotency key with fresh If-Match: '2' advances to version 3.
    const key2 = crypto.randomUUID();
    const v3 = await updateNote(
      alice.ctx,
      note.id,
      2,
      lease2,
      { title: `${note.title} - v3`, body: '버전 3 정상 업데이트' },
      key2
    );
    expect(v3.version).toBe(3);
    await releaseLeaseIfHeld(alice.ctx, note.id, lease2);

    // Cross-user idempotency isolation: bob reusing the exact string key1 on his own valid edit.
    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: bob.username,
          edit: true,
          hours: null,
        })
      ).ok()
    ).toBe(true);

    const bobLease = await acquireLease(bob.ctx, note.id);
    expect(bobLease.version).toBe(3);
    const v4 = await updateNote(
      bob.ctx,
      note.id,
      3,
      bobLease,
      { title: `${note.title} - v4`, body: '밥이 동일 키 문자열로 버전 4 작성' },
      key1
    );
    expect(v4.version).toBe(4);
    expect(v4.body).toBe('밥이 동일 키 문자열로 버전 4 작성');
    await releaseLeaseIfHeld(bob.ctx, note.id, bobLease);
  });

  test('version history is newest-first, owner-only, and records collaborator edits', async () => {
    const tag = uniqueTag('hist');
    const v1 = await createNote(alice.ctx, {
      title: `이력 ${tag} v1`,
      body: '첫 번째 스냅샷',
      approval_required: false,
    });

    const initialVersions = await listVersions(alice.ctx, v1.id);
    expect(initialVersions).toHaveLength(1);
    expect(initialVersions[0]).toMatchObject({
      version: 1,
      title: v1.title,
      body: v1.body,
    });

    const v2 = await editNoteEndToEnd(alice.ctx, v1.id, 1, {
      title: `이력 ${tag} v2`,
      body: '두 번째 스냅샷',
    });
    expect(v2.version).toBe(2);

    const v3 = await editNoteEndToEnd(alice.ctx, v1.id, 2, {
      title: `이력 ${tag} v3`,
      body: '세 번째 스냅샷',
    });
    expect(v3.version).toBe(3);

    // Share with edit permission; collaborator edits v4 but still cannot view versions.
    expect(
      (
        await upsertShare(alice.ctx, v1.id, {
          username: bob.username,
          edit: true,
          hours: null,
        })
      ).ok()
    ).toBe(true);

    const v4 = await editNoteEndToEnd(bob.ctx, v1.id, 3, {
      title: `이력 ${tag} v4`,
      body: '협업자 밥의 네 번째 스냅샷',
    });
    expect(v4.version).toBe(4);

    // Owner sees all 4 revisions strictly newest-first.
    const ownerVersions = await listVersions(alice.ctx, v1.id);
    expect(ownerVersions).toHaveLength(4);
    expect(ownerVersions.map((v) => v.version)).toEqual([4, 3, 2, 1]);
    expect(ownerVersions[0]).toMatchObject({
      version: 4,
      title: `이력 ${tag} v4`,
      body: '협업자 밥의 네 번째 스냅샷',
    });
    expect(ownerVersions[1]).toMatchObject({
      version: 3,
      title: `이력 ${tag} v3`,
      body: '세 번째 스냅샷',
    });
    expect(ownerVersions[2]).toMatchObject({
      version: 2,
      title: `이력 ${tag} v2`,
      body: '두 번째 스냅샷',
    });
    expect(ownerVersions[3]).toMatchObject({
      version: 1,
      title: `이력 ${tag} v1`,
      body: '첫 번째 스냅샷',
    });

    // Shared editor, read-only viewer, and outsider are all forbidden from /versions.
    await expectStatusIn(
      await bob.ctx.get(`${API}/notes/${v1.id}/versions`),
      [403, 404],
      'shared editor cannot read version history'
    );

    expect(
      (
        await upsertShare(alice.ctx, v1.id, {
          username: bob.username,
          edit: false,
          hours: null,
        })
      ).ok()
    ).toBe(true);
    await expectStatusIn(
      await bob.ctx.get(`${API}/notes/${v1.id}/versions`),
      [403, 404],
      'read-only share cannot read version history'
    );

    await expectStatusIn(
      await carol.ctx.get(`${API}/notes/${v1.id}/versions`),
      [403, 404],
      'outsider cannot read version history'
    );

    // Trashing and restoring preserves complete history.
    expect((await setTrashed(alice.ctx, v1.id, true)).ok()).toBe(true);
    expect((await setTrashed(alice.ctx, v1.id, false)).ok()).toBe(true);
    const afterRestoreVersions = await listVersions(alice.ctx, v1.id);
    expect(afterRestoreVersions.map((v) => v.version)).toEqual([4, 3, 2, 1]);
  });

  test('sharing permissions: read-only deny, upgrade/downgrade, validation, and active-lease revoke', async () => {
    const token = uniqueTag('share');
    const note = await createNote(alice.ctx, {
      title: `공유 노트 ${token}`,
      body: `공유 본문 ${token}`,
      approval_required: false,
    });

    // Invalid share requests must fail.
    await expectStatusIn(
      await upsertShare(alice.ctx, note.id, {
        username: `no_such_user_${crypto.randomBytes(4).toString('hex')}`,
        edit: false,
      }),
      [400, 404],
      'share with nonexistent user'
    );
    await expectClientError(
      await upsertShare(alice.ctx, note.id, {
        username: bob.username,
        edit: false,
        hours: -2,
      }),
      'share with negative hours'
    );

    // 1. Read-only share to Bob.
    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: bob.username,
          edit: false,
          hours: null,
        })
      ).ok()
    ).toBe(true);

    const shares1 = await listShares(alice.ctx, note.id);
    expect(shares1).toEqual([
      { user_id: bob.id, username: bob.username, edit: false },
    ]);

    const bobReadNote = await findNote(bob.ctx, note.id);
    expect(bobReadNote).toBeDefined();
    expect(bobReadNote?.owner).toBe(false);
    expect(bobReadNote?.can_edit).toBe(false);
    expect(bobReadNote?.title).toBe(note.title);
    expect(bobReadNote?.body).toBe(note.body);

    const bobSearch = await listNotes(bob.ctx, token);
    expect(bobSearch.some((n) => n.id === note.id)).toBe(true);

    // Read-only Bob is denied all mutating and owner-only actions.
    await expectStatusIn(
      await bob.ctx.post(`${API}/notes/${note.id}/edit-leases`, { data: {} }),
      [403, 404],
      'read-only bob cannot acquire lease'
    );
    await expectStatusIn(
      await putNoteRaw(
        bob.ctx,
        note.id,
        { title: '무단 변경', body: '읽기전용' },
        {
          'If-Match': '1',
          'X-Edit-Lease': `${crypto.randomUUID()}:1`,
          'Idempotency-Key': crypto.randomUUID(),
        }
      ),
      [400, 403, 404, 409],
      'read-only bob cannot PUT'
    );
    await expectStatusIn(
      await bob.ctx.get(`${API}/notes/${note.id}/shares`),
      [403, 404],
      'read-only bob cannot list shares'
    );
    await expectStatusIn(
      await upsertShare(bob.ctx, note.id, { username: carol.username, edit: true }),
      [403, 404],
      'read-only bob cannot reshare'
    );
    await expectStatusIn(
      await revokeShare(bob.ctx, note.id, bob.id),
      [403, 404],
      'read-only bob cannot delete share'
    );

    // 2. Upgrade Bob to edit=true with explicit hours.
    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: bob.username,
          edit: true,
          hours: 24,
        })
      ).ok()
    ).toBe(true);

    const shares2 = await listShares(alice.ctx, note.id);
    expect(shares2).toEqual([
      { user_id: bob.id, username: bob.username, edit: true },
    ]);

    const bobEditView = await findNote(bob.ctx, note.id);
    expect(bobEditView?.owner).toBe(false);
    expect(bobEditView?.can_edit).toBe(true);

    // Bob can now edit, but still cannot manage shares or trash.
    const editedByBob = await editNoteEndToEnd(bob.ctx, note.id, 1, {
      title: `공유 노트 ${token} (밥 수정)`,
      body: '편집 권한으로 수정 완료',
    });
    expect(editedByBob.version).toBe(2);

    await expectStatusIn(
      await bob.ctx.get(`${API}/notes/${note.id}/shares`),
      [403, 404],
      'editor bob still cannot list shares'
    );
    await expectStatusIn(
      await upsertShare(bob.ctx, note.id, { username: carol.username, edit: false }),
      [403, 404],
      'editor bob still cannot add shares'
    );

    // 3. Also share read-only with Carol.
    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: carol.username,
          edit: false,
          hours: 6,
        })
      ).ok()
    ).toBe(true);

    const shares3 = await listShares(alice.ctx, note.id);
    expect(shares3).toHaveLength(2);
    expect(shares3).toContainEqual({
      user_id: bob.id,
      username: bob.username,
      edit: true,
    });
    expect(shares3).toContainEqual({
      user_id: carol.id,
      username: carol.username,
      edit: false,
    });

    // 4. Downgrade Bob to read-only, verify edit denied, then re-enable for active-lease revocation test.
    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: bob.username,
          edit: false,
        })
      ).ok()
    ).toBe(true);
    expect((await findNote(bob.ctx, note.id))?.can_edit).toBe(false);
    await expectStatusIn(
      await bob.ctx.post(`${API}/notes/${note.id}/edit-leases`, { data: {} }),
      [403, 404],
      'downgraded bob cannot acquire lease'
    );

    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: bob.username,
          edit: true,
          hours: 1,
        })
      ).ok()
    ).toBe(true);

    // Bob acquires an active lease right before Alice revokes his access.
    const bobActiveLease = await acquireLease(bob.ctx, note.id);
    expect(bobActiveLease.version).toBe(2);

    const revokeRes = await revokeShare(alice.ctx, note.id, bob.id);
    expect(revokeRes.ok()).toBe(true);

    const sharesAfterRevoke = await listShares(alice.ctx, note.id);
    expect(sharesAfterRevoke.some((s) => s.user_id === bob.id)).toBe(false);
    expect(sharesAfterRevoke.some((s) => s.user_id === carol.id)).toBe(true);

    // Revoked Bob immediately loses list/search visibility and cannot use his previously acquired lease.
    expect(await findNote(bob.ctx, note.id)).toBeUndefined();
    expect((await listNotes(bob.ctx, token)).some((n) => n.id === note.id)).toBe(false);

    await expectStatusIn(
      await putNoteRaw(
        bob.ctx,
        note.id,
        { title: '철회 후 덮어쓰기', body: '차단되어야 함' },
        {
          'If-Match': '2',
          'X-Edit-Lease': leaseHeader(bobActiveLease),
          'Idempotency-Key': crypto.randomUUID(),
        }
      ),
      [403, 404, 409],
      'revoked bob cannot PUT with pre-existing lease'
    );
    await expectStatusIn(
      await renewLease(bob.ctx, note.id, bobActiveLease),
      [403, 404, 409],
      'revoked bob cannot renew lease'
    );
    await expectStatusIn(
      await bob.ctx.post(`${API}/notes/${note.id}/edit-leases`, { data: {} }),
      [403, 404],
      'revoked bob cannot acquire new lease'
    );

    // Note content remains untouched and Carol retains read-only access.
    const aliceAfterRevoke = await findNote(alice.ctx, note.id);
    expect(aliceAfterRevoke?.version).toBe(2);
    expect(aliceAfterRevoke?.body).toBe('편집 권한으로 수정 완료');

    const carolView = await findNote(carol.ctx, note.id);
    expect(carolView).toBeDefined();
    expect(carolView?.can_edit).toBe(false);
    expect(carolView?.body).toBe('편집 권한으로 수정 완료');
  });

  test('protected approval workflow: blocks direct PUT, supports proposals, reject/approve, and stale conflict detection', async () => {
    const tag = uniqueTag('prot');
    const note = await createNote(alice.ctx, {
      title: `보호 문서 ${tag}`,
      body: '승인 없이 직접 수정 불가',
      approval_required: true,
    });
    expect(note.approval_required).toBe(true);
    expect(note.version).toBe(1);

    // Share edit with Bob, read-only with Carol.
    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: bob.username,
          edit: true,
          hours: null,
        })
      ).ok()
    ).toBe(true);
    expect(
      (
        await upsertShare(alice.ctx, note.id, {
          username: carol.username,
          edit: false,
          hours: null,
        })
      ).ok()
    ).toBe(true);

    const bobNote = await findNote(bob.ctx, note.id);
    expect(bobNote?.approval_required).toBe(true);
    expect(bobNote?.can_edit).toBe(true);

    // Direct PUT by Bob must fail (even if a lease were attempted).
    const leaseTry = await bob.ctx.post(`${API}/notes/${note.id}/edit-leases`, {
      data: {},
    });
    if (leaseTry.ok()) {
      const l = await parseJson<EditLease>(leaseTry);
      await expectClientError(
        await putNoteRaw(
          bob.ctx,
          note.id,
          { title: '직접 덮어쓰기', body: '보호 노트 우회 시도' },
          {
            'If-Match': '1',
            'X-Edit-Lease': leaseHeader(l),
            'Idempotency-Key': crypto.randomUUID(),
          }
        ),
        'direct PUT on approval_required note must fail'
      );
      await releaseLeaseIfHeld(bob.ctx, note.id, l);
    } else {
      await expectClientError(
        leaseTry,
        'edit-lease rejected on approval_required note'
      );
      await expectClientError(
        await putNoteRaw(
          bob.ctx,
          note.id,
          { title: '직접 덮어쓰기', body: '보호 노트 우회 시도' },
          {
            'If-Match': '1',
            'X-Edit-Lease': `${crypto.randomUUID()}:1`,
            'Idempotency-Key': crypto.randomUUID(),
          }
        ),
        'direct PUT without lease on approval_required note must fail'
      );
    }

    // Read-only Carol cannot submit proposals.
    await expectStatusIn(
      await submitProposal(carol.ctx, note.id, {
        title: '읽기전용 제안',
        body: '거부되어야 함',
        version: 1,
      }),
      [403, 404],
      'read-only user cannot submit proposal'
    );

    // Bob submitting a proposal with wrong version fails.
    await expectStatusIn(
      await submitProposal(bob.ctx, note.id, {
        title: '잘못된 버전 제안',
        body: '버전 불일치',
        version: 99,
      }),
      [400, 409, 412],
      'proposal with invalid version'
    );

    // 1. Bob submits Proposal P1 (no lease required).
    const p1Title = `제안1 ${tag}`;
    const p1Body = '반려될 첫 번째 수정 제안';
    const p1Res = await submitProposal(bob.ctx, note.id, {
      title: p1Title,
      body: p1Body,
      version: 1,
    });
    expect(p1Res.ok()).toBe(true);
    const p1Created = await parseOptionalJson<{ id?: string }>(p1Res);

    const bobProposals1 = await listProposals(bob.ctx, note.id);
    const p1FromBob = bobProposals1.find(
      (p) =>
        (p1Created?.id ? p.id === p1Created.id : true) &&
        p.title === p1Title &&
        p.body === p1Body
    );
    expect(p1FromBob).toBeDefined();
    expect(p1FromBob?.mine).toBe(true);
    expect(p1FromBob?.version).toBe(1);
    const p1Id = p1FromBob!.id;

    const aliceProposals1 = await listProposals(alice.ctx, note.id);
    const p1FromAlice = aliceProposals1.find((p) => p.id === p1Id);
    expect(p1FromAlice).toBeDefined();
    expect(p1FromAlice?.mine).toBe(false);
    expect(p1FromAlice?.title).toBe(p1Title);
    expect(p1FromAlice?.body).toBe(p1Body);

    // Bob and Carol cannot approve or reject P1.
    await expectStatusIn(
      await decideProposal(bob.ctx, note.id, p1Id, true),
      [403, 404],
      'proposer bob cannot self-approve'
    );
    await expectStatusIn(
      await decideProposal(bob.ctx, note.id, p1Id, false),
      [403, 404],
      'proposer bob cannot decide proposal'
    );
    await expectStatusIn(
      await decideProposal(carol.ctx, note.id, p1Id, true),
      [403, 404],
      'read-only carol cannot approve proposal'
    );

    // Alice rejects P1: note stays at v1, P1 leaves pending list.
    expect((await decideProposal(alice.ctx, note.id, p1Id, false)).ok()).toBe(true);

    const noteAfterReject = await findNote(alice.ctx, note.id);
    expect(noteAfterReject?.version).toBe(1);
    expect(noteAfterReject?.body).toBe('승인 없이 직접 수정 불가');
    expect((await listProposals(alice.ctx, note.id)).some((p) => p.id === p1Id)).toBe(
      false
    );

    // 2. Bob submits two competing proposals P2 (with BOM+CRLF) and P3 at version 1.
    const p2Title = `제안2 승인용 ${tag}`;
    const p2RawBody = '\uFEFF# 승인된 변경\r\n- 항목 A\r\n- 항목 B';
    const p2Res = await submitProposal(bob.ctx, note.id, {
      title: p2Title,
      body: p2RawBody,
      version: 1,
    });
    expect(p2Res.ok()).toBe(true);
    const p2Created = await parseOptionalJson<{ id?: string }>(p2Res);

    const p3Title = `제안3 경쟁 ${tag}`;
    const p3Body = '버전 1 기준 경쟁 제안 (구버전 충돌 검증)';
    const p3Res = await submitProposal(bob.ctx, note.id, {
      title: p3Title,
      body: p3Body,
      version: 1,
    });
    expect(p3Res.ok()).toBe(true);
    const p3Created = await parseOptionalJson<{ id?: string }>(p3Res);

    const pendingBeforeApprove = await listProposals(alice.ctx, note.id);
    const p2 = pendingBeforeApprove.find(
      (p) => (p2Created?.id ? p.id === p2Created.id : p.title === p2Title)
    );
    const p3 = pendingBeforeApprove.find(
      (p) => (p3Created?.id ? p.id === p3Created.id : p.title === p3Title)
    );
    expect(p2).toBeDefined();
    expect(p3).toBeDefined();
    expect(p2!.id).not.toBe(p3!.id);

    // Alice approves P2 -> note advances to v2 and version history records it.
    expect((await decideProposal(alice.ctx, note.id, p2!.id, true)).ok()).toBe(true);

    const noteV2Alice = await findNote(alice.ctx, note.id);
    expect(noteV2Alice?.version).toBe(2);
    expect(noteV2Alice?.title).toBe(p2Title);
    expectTextPreservedOrNormalized(noteV2Alice!.body, p2RawBody);

    const noteV2Bob = await findNote(bob.ctx, note.id);
    expect(noteV2Bob?.version).toBe(2);
    expect(noteV2Bob?.body).toBe(noteV2Alice?.body);

    const versionsAfterApprove = await listVersions(alice.ctx, note.id);
    expect(versionsAfterApprove.map((v) => v.version)).toEqual([2, 1]);
    expect(versionsAfterApprove[0].title).toBe(p2Title);
    expect(versionsAfterApprove[0].body).toBe(noteV2Alice?.body);
    expect(versionsAfterApprove[1].body).toBe('승인 없이 직접 수정 불가');

    // Re-approving P2 must fail.
    await expectStatusIn(
      await decideProposal(alice.ctx, note.id, p2!.id, true),
      [400, 404, 409],
      're-approving already decided proposal'
    );

    // Approving stale P3 (still based on version 1) must fail and not clobber v2.
    await expectStatusIn(
      await decideProposal(alice.ctx, note.id, p3!.id, true),
      [400, 404, 409, 412],
      'approving stale proposal targeting version 1'
    );
    const stillV2 = await findNote(alice.ctx, note.id);
    expect(stillV2?.version).toBe(2);
    expect(stillV2?.title).toBe(p2Title);
    expect(stillV2?.body).toBe(noteV2Alice?.body);

    // 3. Submitting and approving a fresh proposal against version 2 advances to version 3.
    const p4Title = `제안4 최신 ${tag}`;
    const p4Body = '버전 2 기준 후속 제안';
    expect(
      (
        await submitProposal(bob.ctx, note.id, {
          title: p4Title,
          body: p4Body,
          version: 2,
        })
      ).ok()
    ).toBe(true);

    const pendingV2 = await listProposals(alice.ctx, note.id);
    const p4 = pendingV2.find((p) => p.title === p4Title && p.version === 2);
    expect(p4).toBeDefined();

    expect((await decideProposal(alice.ctx, note.id, p4!.id, true)).ok()).toBe(true);
    const noteV3 = await findNote(alice.ctx, note.id);
    expect(noteV3?.version).toBe(3);
    expect(noteV3?.title).toBe(p4Title);
    expect(noteV3?.body).toBe(p4Body);
  });

  test('strict cross-user privacy isolation and safe nonexistent resource responses', async () => {
    const privateSecret = `topsecret_${crypto.randomBytes(8).toString('hex')}`;
    const proposalSecret = `propsecret_${crypto.randomBytes(8).toString('hex')}`;

    const privateNote = await createNote(alice.ctx, {
      title: `비공개 기밀 ${privateSecret}`,
      body: `유출 금지 본문 ${privateSecret}`,
      approval_required: false,
    });

    const teamProtectedNote = await createNote(alice.ctx, {
      title: `팀 전용 보호 문서 ${proposalSecret}`,
      body: '앨리스와 밥만 접근 가능',
      approval_required: true,
    });
    expect(
      (
        await upsertShare(alice.ctx, teamProtectedNote.id, {
          username: bob.username,
          edit: true,
          hours: null,
        })
      ).ok()
    ).toBe(true);
    expect(
      (
        await submitProposal(bob.ctx, teamProtectedNote.id, {
          title: `비공개 제안 ${proposalSecret}`,
          body: `기밀 제안 본문 ${proposalSecret}`,
          version: 1,
        })
      ).ok()
    ).toBe(true);
    const teamProposals = await listProposals(alice.ctx, teamProtectedNote.id);
    expect(teamProposals.length).toBeGreaterThanOrEqual(1);
    const teamProposalId = teamProposals[0].id;

    // Carol (outsider) sees neither note in list or search.
    const carolAll = await listNotes(carol.ctx);
    expect(carolAll.some((n) => n.id === privateNote.id)).toBe(false);
    expect(carolAll.some((n) => n.id === teamProtectedNote.id)).toBe(false);
    expect(JSON.stringify(carolAll)).not.toContain(privateSecret);
    expect(JSON.stringify(carolAll)).not.toContain(proposalSecret);

    expect(await listNotes(carol.ctx, privateSecret)).toHaveLength(0);
    expect(await listNotes(carol.ctx, proposalSecret)).toHaveLength(0);

    // Bob (collaborator on teamProtectedNote) must NOT see Alice's separate privateNote.
    expect(await findNote(bob.ctx, privateNote.id)).toBeUndefined();
    expect(await listNotes(bob.ctx, privateSecret)).toHaveLength(0);

    // Probe every endpoint on Alice's private note as both Carol and Bob.
    for (const [label, user] of [
      ['carol', carol],
      ['bob', bob],
    ] as const) {
      const checks: Array<[string, Promise<APIResponse>]> = [
        ['GET versions', user.ctx.get(`${API}/notes/${privateNote.id}/versions`)],
        [
          'POST edit-leases',
          user.ctx.post(`${API}/notes/${privateNote.id}/edit-leases`, { data: {} }),
        ],
        [
          'PUT note',
          putNoteRaw(
            user.ctx,
            privateNote.id,
            { title: '침입', body: '시도' },
            {
              'If-Match': '1',
              'X-Edit-Lease': `${crypto.randomUUID()}:1`,
              'Idempotency-Key': crypto.randomUUID(),
            }
          ),
        ],
        ['POST trash', setTrashed(user.ctx, privateNote.id, true)],
        ['GET shares', user.ctx.get(`${API}/notes/${privateNote.id}/shares`)],
        [
          'POST shares',
          upsertShare(user.ctx, privateNote.id, {
            username: user.username,
            edit: true,
          }),
        ],
        ['DELETE shares', revokeShare(user.ctx, privateNote.id, alice.id)],
        ['GET proposals', user.ctx.get(`${API}/notes/${privateNote.id}/proposals`)],
        [
          'POST proposals',
          submitProposal(user.ctx, privateNote.id, {
            title: '침입 제안',
            body: '거부',
            version: 1,
          }),
        ],
      ];

      for (const [name, promise] of checks) {
        const res = await promise;
        const bodyText = await expectStatusIn(
          res,
          [403, 404],
          `${label} ${name} on privateNote`
        );
        expect(bodyText).not.toContain(privateSecret);
      }
    }

    // Carol cannot access or act on the Alice+Bob teamProtectedNote or its proposals.
    const carolTeamChecks: Array<[string, Promise<APIResponse>]> = [
      ['GET proposals', carol.ctx.get(`${API}/notes/${teamProtectedNote.id}/proposals`)],
      [
        'POST proposals',
        submitProposal(carol.ctx, teamProtectedNote.id, {
          title: '외부인 제안',
          body: '차단',
          version: 1,
        }),
      ],
      [
        'POST decide proposal',
        decideProposal(carol.ctx, teamProtectedNote.id, teamProposalId, true),
      ],
      ['GET shares', carol.ctx.get(`${API}/notes/${teamProtectedNote.id}/shares`)],
      ['DELETE bob share', revokeShare(carol.ctx, teamProtectedNote.id, bob.id)],
    ];

    for (const [name, promise] of carolTeamChecks) {
      const res = await promise;
      const bodyText = await expectStatusIn(
        res,
        [403, 404],
        `carol ${name} on teamProtectedNote`
      );
      expect(bodyText).not.toContain(proposalSecret);
    }

    // Nonexistent note UUID must return clean 403/404, never 500.
    const missingId = crypto.randomUUID();
    await expectStatusIn(
      await alice.ctx.get(`${API}/notes/${missingId}/versions`),
      [403, 404],
      'missing note versions'
    );
    await expectStatusIn(
      await alice.ctx.post(`${API}/notes/${missingId}/edit-leases`, { data: {} }),
      [403, 404],
      'missing note lease'
    );
    await expectStatusIn(
      await setTrashed(alice.ctx, missingId, true),
      [403, 404],
      'missing note trash'
    );
    await expectStatusIn(
      await alice.ctx.get(`${API}/notes/${missingId}/shares`),
      [403, 404],
      'missing note shares'
    );
    await expectStatusIn(
      await alice.ctx.get(`${API}/notes/${missingId}/proposals`),
      [403, 404],
      'missing note proposals'
    );
  });

  test('drafts upsert, empty-body delete, independence from note content, and per-user draft isolation', async () => {
    const sharedNote = await createNote(alice.ctx, {
      title: `초안 격리 노트 ${uniqueTag('draft')}`,
      body: '확정된 노트 본문',
      approval_required: false,
    });
    expect(
      (
        await upsertShare(alice.ctx, sharedNote.id, {
          username: bob.username,
          edit: true,
          hours: null,
        })
      ).ok()
    ).toBe(true);

    const sharedTarget = sharedNote.id;
    const logicalTarget = `compose-${uniqueTag('new')}`;
    const aliceDraft1 = `앨리스 전용 초안 1 (${uniqueTag('a1')})`;
    const aliceDraft2 = `앨리스 갱신 초안 2 (${uniqueTag('a2')})`;
    const bobDraft1 = `밥 전용 초안 1 (${uniqueTag('b1')})`;

    // Both Alice and Bob save drafts for the EXACT same targets.
    expect((await putDraft(alice.ctx, sharedTarget, aliceDraft1)).ok()).toBe(true);
    expect((await putDraft(alice.ctx, logicalTarget, '앨리스 새 글 초안')).ok()).toBe(
      true
    );
    expect((await putDraft(bob.ctx, sharedTarget, bobDraft1)).ok()).toBe(true);
    expect((await putDraft(bob.ctx, logicalTarget, '밥 새 글 초안')).ok()).toBe(true);

    // Upsert Alice's sharedTarget draft; must not create duplicate entries.
    expect((await putDraft(alice.ctx, sharedTarget, aliceDraft2)).ok()).toBe(true);

    const aliceDrafts = await listDrafts(alice.ctx);
    const aliceSharedMatches = aliceDrafts.filter((d) => d.target === sharedTarget);
    expect(aliceSharedMatches).toHaveLength(1);
    expect(aliceSharedMatches[0].body).toBe(aliceDraft2);
    expect(
      aliceDrafts.find((d) => d.target === logicalTarget)?.body
    ).toBe('앨리스 새 글 초안');
    expect(JSON.stringify(aliceDrafts)).not.toContain(bobDraft1);

    const bobDrafts = await listDrafts(bob.ctx);
    const bobSharedMatches = bobDrafts.filter((d) => d.target === sharedTarget);
    expect(bobSharedMatches).toHaveLength(1);
    expect(bobSharedMatches[0].body).toBe(bobDraft1);
    expect(bobDrafts.find((d) => d.target === logicalTarget)?.body).toBe('밥 새 글 초안');
    expect(JSON.stringify(bobDrafts)).not.toContain(aliceDraft2);

    // Carol sees neither Alice's nor Bob's drafts.
    const carolDrafts = await listDrafts(carol.ctx);
    expect(carolDrafts.some((d) => d.target === sharedTarget)).toBe(false);
    expect(carolDrafts.some((d) => d.target === logicalTarget)).toBe(false);

    // Saving drafts must NOT mutate the actual note or its version history.
    const untouchedNote = await findNote(alice.ctx, sharedNote.id);
    expect(untouchedNote?.version).toBe(1);
    expect(untouchedNote?.body).toBe('확정된 노트 본문');
    expect((await listVersions(alice.ctx, sharedNote.id)).map((v) => v.version)).toEqual([
      1,
    ]);

    // Bob deletes his drafts by sending empty body ''; Alice's drafts remain completely intact.
    expect((await putDraft(bob.ctx, sharedTarget, '')).ok()).toBe(true);
    expect((await putDraft(bob.ctx, logicalTarget, '')).ok()).toBe(true);

    const bobAfterDelete = await listDrafts(bob.ctx);
    expect(bobAfterDelete.some((d) => d.target === sharedTarget)).toBe(false);
    expect(bobAfterDelete.some((d) => d.target === logicalTarget)).toBe(false);

    const aliceStillIntact = await listDrafts(alice.ctx);
    expect(aliceStillIntact.find((d) => d.target === sharedTarget)?.body).toBe(
      aliceDraft2
    );
    expect(aliceStillIntact.find((d) => d.target === logicalTarget)?.body).toBe(
      '앨리스 새 글 초안'
    );

    // Alice deletes her drafts; deleting a nonexistent target with '' is idempotent.
    expect((await putDraft(alice.ctx, sharedTarget, '')).ok()).toBe(true);
    expect((await putDraft(alice.ctx, logicalTarget, '')).ok()).toBe(true);
    expect(
      (await putDraft(alice.ctx, `absent-${uniqueTag('none')}`, '')).ok()
    ).toBe(true);

    const aliceAfterDelete = await listDrafts(alice.ctx);
    expect(aliceAfterDelete.some((d) => d.target === sharedTarget)).toBe(false);
    expect(aliceAfterDelete.some((d) => d.target === logicalTarget)).toBe(false);
  });
});
