import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/?mock=1');
  await page.locator('#spike-panel-root').waitFor({ state: 'attached' });
});

test('bridge sends method, path, headers and JSON/text/binary/FormData bodies', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const json = await fetch('/api/v1/__echo?x=1', {
      method: 'POST',
      headers: { 'X-SynaLogue': '1', 'X-Test': 'abc', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: '세계' }),
      keepalive: true,
    });
    const jsonBody = await json.json();

    const request = await fetch(
      new Request('/api/v1/__echo?req=1', {
        method: 'PUT',
        headers: { 'X-Req': 'r' },
        body: 'request-body',
      }),
    );
    const requestBody = await request.json();

    const urlInput = await fetch(new URL('/api/v1/__echo?url=1', location.href));
    const urlBody = await urlInput.json();

    const buffer = new Uint8Array([0, 1, 2, 255]).buffer;
    const binary = await fetch('/api/v1/__echo', { method: 'POST', body: buffer });
    const binaryBody = await binary.json();

    const form = new FormData();
    form.append('note', '값');
    form.append('file', new Blob(['hello-file'], { type: 'text/plain' }), 'a.txt');
    const formRes = await fetch('/api/v1/__echo', { method: 'POST', body: form });
    const formBody = await formRes.json();

    const decode = (b64: string | null) =>
      new TextDecoder().decode(
        Uint8Array.from(atob(b64 ?? ''), (c) => c.charCodeAt(0)),
      );
    return {
      jsonStatus: json.status,
      jsonBody,
      jsonText: decode(jsonBody.bodyBase64),
      requestBody,
      urlInputStatus: urlInput.status,
      urlBody,
      binaryStatus: binary.status,
      binaryBody,
      formStatus: formRes.status,
      formBody,
      formText: decode(formBody.bodyBase64),
    };
  });

  expect(result.jsonStatus).toBe(200);
  expect(result.jsonBody.method).toBe('POST');
  expect(result.jsonBody.path).toBe('/api/v1/__echo?x=1');
  expect(result.jsonBody.headers['x-synalogue']).toBe('1');
  expect(result.jsonBody.headers['x-test']).toBe('abc');
  expect(result.jsonBody.headers['content-type']).toBe('application/json');
  expect(result.jsonText).toBe(JSON.stringify({ hello: '세계' }));

  expect(result.requestBody.method).toBe('PUT');
  expect(result.requestBody.path).toBe('/api/v1/__echo?req=1');
  expect(result.requestBody.headers['x-req']).toBe('r');
  expect(result.requestBody.headers['content-type']).toBe('text/plain;charset=UTF-8');
  expect(
    new TextDecoder().decode(
      Uint8Array.from(atob(result.requestBody.bodyBase64), (c) => c.charCodeAt(0)),
    ),
  ).toBe('request-body');

  expect(result.urlInputStatus).toBe(200);
  expect(result.urlBody.path).toBe('/api/v1/__echo?url=1');

  expect(result.binaryStatus).toBe(200);
  expect(result.binaryBody.bodyBase64).toBe('AAEC/w==');
  expect(result.binaryBody.headers['content-type']).toBeUndefined();

  expect(result.formStatus).toBe(200);
  expect(result.formBody.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
  expect(result.formText).toContain('hello-file');
  expect(result.formText).toContain('a.txt');
  expect(result.formText).toContain('값');
});

test('bridge returns real 204/304 responses without a body', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const r204 = await fetch('/api/v1/__status/204');
    const r304 = await fetch('/api/v1/__status/304');
    return {
      s204: r204.status,
      body204: r204.body,
      text204: await r204.text(),
      s304: r304.status,
      body304: r304.body,
      text304: await r304.text(),
    };
  });
  expect(result.s204).toBe(204);
  expect(result.body204).toBeNull();
  expect(result.text204).toBe('');
  expect(result.s304).toBe(304);
  expect(result.body304).toBeNull();
  expect(result.text304).toBe('');
});

test('bridge rejects aborted requests with AbortError', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const controller = new AbortController();
    const pending = fetch('/api/v1/__slow', { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    let name = '';
    try {
      await pending;
    } catch (error) {
      name = (error as Error).name;
    }

    const pre = new AbortController();
    pre.abort();
    let preName = '';
    try {
      await fetch('/api/v1/__echo', { signal: pre.signal });
    } catch (error) {
      preName = (error as Error).name;
    }
    return { name, preName };
  });
  expect(result.name).toBe('AbortError');
  expect(result.preName).toBe('AbortError');
});

test('bridge rejects other origins and passes same-origin assets through', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    let crossOrigin = '';
    try {
      await fetch('https://example.com/api/v1/me');
    } catch (error) {
      crossOrigin = `${(error as Error).name}:${(error as Error).message}`;
    }
    const asset = await fetch('/favicon.svg');
    return {
      crossOrigin,
      assetStatus: asset.status,
      assetText: await asset.text(),
    };
  });
  expect(result.crossOrigin).toMatch(/^TypeError:/);
  expect(result.assetStatus).toBe(200);
  expect(result.assetText).toContain('<svg');
});

test('bridge passes ipc: and spikefile: protocol forms to original fetch', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const ipc = [];
    for (const url of ['ipc://localhost/api_request', 'http://ipc.localhost/api_request']) {
      const res = await fetch(url);
      ipc.push({ status: res.status, body: await res.json() });
    }

    const spike = [];
    for (const [index, base] of [
      'spikefile://localhost',
      'http://spikefile.localhost',
    ].entries()) {
      const url = `${base}/probe-${index}.bin`;
      const put = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array([1, 2, 3, index]),
      });
      const putBody = await put.json();
      const get = await fetch(url);
      const bytes = Array.from(new Uint8Array(await get.arrayBuffer()));
      spike.push({ putStatus: put.status, putBody, getStatus: get.status, bytes });
    }
    return { ipc, spike };
  });

  expect(result.ipc[0]).toEqual({
    status: 200,
    body: { passthrough: true, url: 'ipc://localhost/api_request' },
  });
  expect(result.ipc[1]).toEqual({
    status: 200,
    body: { passthrough: true, url: 'http://ipc.localhost/api_request' },
  });
  expect(result.spike[0]).toMatchObject({
    putStatus: 200,
    putBody: { size: 4 },
    getStatus: 200,
    bytes: [1, 2, 3, 0],
  });
  expect(result.spike[1]).toMatchObject({
    putStatus: 200,
    putBody: { size: 4 },
    getStatus: 200,
    bytes: [1, 2, 3, 1],
  });
});

test('WebSocket stub opens /api/v1/events quietly', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const ws = new WebSocket(`ws://${location.host}/api/v1/events`);
    let messages = 0;
    let opened = false;
    ws.onmessage = () => messages++;
    const openPromise = new Promise<boolean>((resolve) => {
      ws.onopen = () => {
        opened = true;
        resolve(true);
      };
      setTimeout(() => resolve(false), 1000);
    });
    await openPromise;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const state = ws.readyState;
    ws.close();
    return { opened, messages, state };
  });
  expect(result).toEqual({ opened: true, messages: 0, state: 1 });
});
