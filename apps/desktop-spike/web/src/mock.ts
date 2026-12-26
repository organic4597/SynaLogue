import { bytesToBase64, sha256Hex, toBytes } from './codec';
import type { Invoke, InvokeOptions, SpikeRuntime } from './runtime';

type Conflict = {
  noteId: string;
  title: string;
  localTitle: string;
  localBody: string;
  serverTitle: string;
  serverBody: string;
};

type Recovery = {
  id: string;
  noteId: string;
  title: string;
  body: string;
  createdAt: string;
};

type StoredFile = { bytes: Uint8Array; sha256: string; size: number };

function jsonBody(status: number, value: unknown) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyBase64: bytesToBase64(
      new TextEncoder().encode(JSON.stringify(value)),
    ),
  };
}

function validateName(name: string): string {
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new Error('invalid file name');
  }
  return name;
}

export function createMockRuntime(originalFetch: typeof fetch): SpikeRuntime {
  const conflicts = new Map<string, Conflict>();
  const recoveries: Recovery[] = [];
  const files = new Map<string, StoredFile>();
  let recoverySeq = 0;

  const storeFile = async (name: string, bytes: Uint8Array) => {
    const value = { bytes: new Uint8Array(bytes), sha256: await sha256Hex(bytes), size: bytes.byteLength };
    files.set(validateName(name), value);
    return { sha256: value.sha256, size: value.size };
  };

  const invoke: Invoke = async (cmd, rawArgs, options: InvokeOptions = {}) => {
    switch (cmd) {
      case 'api_request': {
        const args = rawArgs as {
          method: string;
          path: string;
          headers: Record<string, string>;
          bodyBase64: string | null;
        };
        if (args.path.startsWith('/api/v1/__echo')) {
          return jsonBody(200, {
            method: args.method,
            path: args.path,
            headers: args.headers,
            bodyBase64: args.bodyBase64,
          });
        }
        if (args.path === '/api/v1/__status/204' || args.path === '/api/v1/__status/304') {
          return { status: Number(args.path.slice(-3)), headers: {}, bodyBase64: '' };
        }
        if (args.path === '/api/v1/__slow') {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return jsonBody(200, { slow: true });
        }
        if (args.path === '/api/v1/me?optional=1') return jsonBody(200, null);
        if (args.path === '/api/v1/oauth/providers') return jsonBody(200, []);
        return jsonBody(404, { error: '없는 경로입니다.' });
      }
      case 'app_info':
        return {
          os: 'mock',
          arch: 'browser',
          webview: 'chromium',
          dbPath: '/mock/synalogue.db',
          noteCount: 3,
        };
      case 'conflict_create': {
        conflicts.set('conflict-1', {
          noteId: 'conflict-1',
          title: '충돌 시험',
          localTitle: '충돌 시험 (이 PC)',
          localBody: '이 PC에서 고친 내용',
          serverTitle: '충돌 시험 (서버)',
          serverBody: '서버에서 고친 내용',
        });
        return { noteId: 'conflict-1' };
      }
      case 'conflict_list':
        return Array.from(conflicts.values()).map((item) => ({ ...item }));
      case 'conflict_resolve': {
        const { noteId, choice } = rawArgs as { noteId: string; choice: string };
        const conflict = conflicts.get(noteId);
        if (conflict) {
          if (choice === 'local' || choice === 'server') {
            recoveries.push({
              id: `rec-${++recoverySeq}`,
              noteId,
              title: choice === 'local' ? conflict.serverTitle : conflict.localTitle,
              body: choice === 'local' ? conflict.serverBody : conflict.localBody,
              createdAt: new Date().toISOString(),
            });
          }
          conflicts.delete(noteId);
        }
        return null;
      }
      case 'recovery_list':
        return recoveries.map((item) => ({ ...item }));
      case 'file_put': {
        const encoded =
          Object.entries(options.headers ?? {}).find(
            ([key]) => key.toLowerCase() === 'x-name',
          )?.[1] ?? '';
        return storeFile(decodeURIComponent(encoded), toBytes(rawArgs));
      }
      case 'file_get': {
        const { name } = rawArgs as { name: string };
        const file = files.get(validateName(name));
        if (!file) throw new Error('file not found');
        return file.bytes.slice().buffer;
      }
      default:
        throw new Error(`unknown command: ${cmd}`);
    }
  };

  const nativeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const url = new URL(rawUrl, location.href);
    const isIpc = url.protocol === 'ipc:' || url.hostname === 'ipc.localhost';
    if (isIpc) {
      return new Response(JSON.stringify({ passthrough: true, url: url.href }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const isSpikefile =
      url.protocol === 'spikefile:' ||
      url.hostname === 'spikefile.localhost' ||
      url.hostname === 'spikefile';
    if (!isSpikefile) return originalFetch(input, init);

    const name = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (name.includes('/')) {
      return new Response(JSON.stringify({ error: 'invalid file name' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PUT') {
      try {
        const bytes =
          init?.body == null
            ? new Uint8Array()
            : new Uint8Array(await new Response(init.body).arrayBuffer());
        const info = await storeFile(name, bytes);
        return new Response(JSON.stringify(info), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      } catch (error) {
        return new Response(
          JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
    }
    if (method === 'GET') {
      const file = files.get(validateName(name));
      if (!file) {
        return new Response(JSON.stringify({ error: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(file.bytes.slice() as unknown as BodyInit, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    return new Response(JSON.stringify({ error: 'method not allowed' }), {
      status: 405,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  return { mock: true, invoke, nativeFetch };
}
