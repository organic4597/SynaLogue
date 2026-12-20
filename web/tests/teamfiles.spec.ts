import { test, expect, request, type APIRequestContext } from '@playwright/test';
import crypto from 'node:crypto';

const BASE_URL = 'http://127.0.0.1:39743/api/v1/';
const EXTRA_HEADERS = { 'X-SynaLogue': '1' };

async function createAuthedUser(tag: string) {
  const ctx = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: EXTRA_HEADERS,
  });
  const suffix = crypto.randomBytes(6).toString('hex');
  const username = `tf_${tag}_${suffix}`.toLowerCase();
  const res = await ctx.post('signup', {
    data: {
      email: `${username}@example.test`,
      username,
      display_name: `테스터_${tag}`,
      password: 'test-pass-long-password',
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = (await res.json()) as { id: string };
  expect(body.id).toBeTruthy();
  return { ctx, userId: body.id, username };
}

async function createServerChannelMessage(ctx: APIRequestContext) {
  const sRes = await ctx.post('servers', {
    data: { name: `팀파일-${crypto.randomBytes(3).toString('hex')}` },
  });
  expect(sRes.ok(), await sRes.text()).toBeTruthy();
  const { id: sid } = (await sRes.json()) as { id: string };

  const detailRes = await ctx.get(`servers/${sid}`);
  expect(detailRes.ok(), await detailRes.text()).toBeTruthy();
  const detail = (await detailRes.json()) as { channels: { id: string }[] };
  expect(detail.channels.length).toBeGreaterThan(0);
  const cid = detail.channels[0].id;

  const mRes = await ctx.post(`servers/${sid}/channels/${cid}/messages`, {
    data: {
      body: '파일 첨부 테스트 메시지',
      client_id: crypto.randomUUID(),
    },
  });
  expect(mRes.ok(), await mRes.text()).toBeTruthy();
  const { id: mid } = (await mRes.json()) as { id: string };

  return { sid, cid, mid };
}

test.describe('teamfiles API', () => {
  test('업로드, 목록 조회, nosniff 다운로드 및 위험 MIME 무력화', async () => {
    const owner = await createAuthedUser('owner');
    try {
      const { sid, cid, mid } = await createServerChannelMessage(owner.ctx);

      const content = Buffer.from('안녕하세요 SynaLogue 첨부 파일 내용입니다.\n', 'utf8');
      const uploadRes = await owner.ctx.post(`servers/${sid}/channels/${cid}/messages/${mid}/files`, {
        multipart: {
          file: {
            name: '보고서-2026.txt',
            mimeType: 'text/plain',
            buffer: content,
          },
        },
      });
      expect(uploadRes.ok(), await uploadRes.text()).toBeTruthy();
      const uploaded = (await uploadRes.json()) as {
        id: string;
        filename: string;
        size_bytes: number;
        sha256: string;
        can_delete: boolean;
      };
      expect(uploaded.id).toBeTruthy();
      expect(uploaded.filename).toBe('보고서-2026.txt');
      expect(uploaded.size_bytes).toBe(content.length);
      expect(uploaded.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(uploaded.can_delete).toBe(true);

      const msgListRes = await owner.ctx.get(`servers/${sid}/channels/${cid}/messages/${mid}/files`);
      expect(msgListRes.ok(), await msgListRes.text()).toBeTruthy();
      const msgList = (await msgListRes.json()) as {
        files: { id: string; filename: string }[];
        can_upload: boolean;
        server_used_bytes: number;
      };
      expect(msgList.can_upload).toBe(true);
      expect(msgList.server_used_bytes).toBe(content.length);
      expect(msgList.files.some((f) => f.id === uploaded.id)).toBe(true);

      const chanListRes = await owner.ctx.get(`servers/${sid}/channels/${cid}/files`);
      expect(chanListRes.ok(), await chanListRes.text()).toBeTruthy();
      const chanList = (await chanListRes.json()) as {
        files: { id: string }[];
        server_quota_bytes: number;
      };
      expect(chanList.server_quota_bytes).toBe(10 * 1024 * 1024 * 1024);
      expect(chanList.files.some((f) => f.id === uploaded.id)).toBe(true);

      const dlRes = await owner.ctx.get(`servers/${sid}/channels/${cid}/files/${uploaded.id}`);
      expect(dlRes.status()).toBe(200);
      expect(dlRes.headers()['x-content-type-options']).toBe('nosniff');
      expect(dlRes.headers()['content-disposition']).toContain('attachment');
      expect(dlRes.headers()['content-disposition']).toContain("filename*=UTF-8''");
      expect(dlRes.headers()['content-security-policy']).toContain('sandbox');
      expect(await dlRes.body()).toEqual(content);

      const htmlPayload = Buffer.from('<!doctype html><script>alert(1)</script>', 'utf8');
      const htmlUp = await owner.ctx.post(`servers/${sid}/channels/${cid}/messages/${mid}/files`, {
        multipart: {
          file: {
            name: 'unsafe.html',
            mimeType: 'text/html',
            buffer: htmlPayload,
          },
        },
      });
      expect(htmlUp.ok(), await htmlUp.text()).toBeTruthy();
      const htmlFile = (await htmlUp.json()) as { id: string };

      const htmlDl = await owner.ctx.get(`servers/${sid}/channels/${cid}/files/${htmlFile.id}`);
      expect(htmlDl.status()).toBe(200);
      expect(htmlDl.headers()['content-type']).toBe('application/octet-stream');
      expect(htmlDl.headers()['x-content-type-options']).toBe('nosniff');
      expect(htmlDl.headers()['content-disposition']).toContain('attachment');
      expect(await htmlDl.body()).toEqual(htmlPayload);
    } finally {
      await owner.ctx.dispose();
    }
  });

  test('비멤버 RLS 차단: 조회, 다운로드, 업로드, 삭제 모두 거부', async () => {
    const owner = await createAuthedUser('rls1');
    const outsider = await createAuthedUser('rls2');
    try {
      const { sid, cid, mid } = await createServerChannelMessage(owner.ctx);

      const payload = Buffer.from('기밀 파일 데이터', 'utf8');
      const up = await owner.ctx.post(`servers/${sid}/channels/${cid}/messages/${mid}/files`, {
        multipart: {
          file: { name: 'secret.txt', mimeType: 'text/plain', buffer: payload },
        },
      });
      expect(up.ok(), await up.text()).toBeTruthy();
      const { id: fid } = (await up.json()) as { id: string };

      expect((await outsider.ctx.get(`servers/${sid}/channels/${cid}/files`)).status()).toBe(404);
      expect(
        (await outsider.ctx.get(`servers/${sid}/channels/${cid}/messages/${mid}/files`)).status(),
      ).toBe(404);
      expect(
        (await outsider.ctx.get(`servers/${sid}/channels/${cid}/files/${fid}`)).status(),
      ).toBe(404);
      expect(
        (
          await outsider.ctx.post(`servers/${sid}/channels/${cid}/messages/${mid}/files`, {
            multipart: {
              file: { name: 'hack.txt', mimeType: 'text/plain', buffer: Buffer.from('x') },
            },
          })
        ).status(),
      ).toBe(404);
      expect(
        (await outsider.ctx.delete(`servers/${sid}/channels/${cid}/files/${fid}`)).status(),
      ).toBe(404);

      const stillThere = await owner.ctx.get(`servers/${sid}/channels/${cid}/files/${fid}`);
      expect(stillThere.status()).toBe(200);
      expect(await stillThere.body()).toEqual(payload);
    } finally {
      await owner.ctx.dispose();
      await outsider.ctx.dispose();
    }
  });

  test('빈 파일 거부, 메시지당 10개 제한, 삭제 후 용량 회수', async () => {
    const owner = await createAuthedUser('limit');
    try {
      const { sid, cid, mid } = await createServerChannelMessage(owner.ctx);

      const emptyRes = await owner.ctx.post(`servers/${sid}/channels/${cid}/messages/${mid}/files`, {
        multipart: {
          file: { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
        },
      });
      expect(emptyRes.status()).toBe(400);

      const uploadedIds: string[] = [];
      const chunk = Buffer.from('0123456789abcdef', 'utf8');
      for (let i = 1; i <= 10; i++) {
        const res = await owner.ctx.post(`servers/${sid}/channels/${cid}/messages/${mid}/files`, {
          multipart: {
            file: { name: `file-${i}.bin`, mimeType: 'application/octet-stream', buffer: chunk },
          },
        });
        expect(res.ok(), await res.text()).toBeTruthy();
        const item = (await res.json()) as { id: string };
        uploadedIds.push(item.id);
      }

      const eleventh = await owner.ctx.post(`servers/${sid}/channels/${cid}/messages/${mid}/files`, {
        multipart: {
          file: { name: 'file-11.bin', mimeType: 'application/octet-stream', buffer: chunk },
        },
      });
      expect(eleventh.status()).toBe(409);

      const beforeDel = (await (
        await owner.ctx.get(`servers/${sid}/channels/${cid}/files`)
      ).json()) as { server_used_bytes: number };
      expect(beforeDel.server_used_bytes).toBe(chunk.length * 10);

      const delRes = await owner.ctx.delete(`servers/${sid}/channels/${cid}/files/${uploadedIds[0]}`);
      expect(delRes.ok(), await delRes.text()).toBeTruthy();

      expect(
        (await owner.ctx.get(`servers/${sid}/channels/${cid}/files/${uploadedIds[0]}`)).status(),
      ).toBe(404);

      const afterDel = (await (
        await owner.ctx.get(`servers/${sid}/channels/${cid}/files`)
      ).json()) as { server_used_bytes: number };
      expect(afterDel.server_used_bytes).toBe(chunk.length * 9);

      const retryRes = await owner.ctx.post(`servers/${sid}/channels/${cid}/messages/${mid}/files`, {
        multipart: {
          file: { name: 'file-replacement.bin', mimeType: 'application/octet-stream', buffer: chunk },
        },
      });
      expect(retryRes.ok(), await retryRes.text()).toBeTruthy();
    } finally {
      await owner.ctx.dispose();
    }
  });
});
