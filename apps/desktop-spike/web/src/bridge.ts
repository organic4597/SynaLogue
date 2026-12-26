import { base64ToBytes, bytesToBase64 } from './codec';
import type { SpikeRuntime } from './runtime';

type ApiResponse = {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
};

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

export function installFetchBridge(runtime: SpikeRuntime): void {
  const originalFetch = runtime.nativeFetch;

  async function readBody(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
  ): Promise<{ bytes: Uint8Array; contentType?: string } | null> {
    if (init?.body !== undefined && init.body !== null) {
      // Response serializes every BodyInit the way fetch does (including FormData boundaries).
      const response = new Response(init.body);
      const contentType = response.headers.get('content-type') ?? undefined;
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        contentType,
      };
    }
    if (input instanceof Request && input.body !== null) {
      return {
        bytes: new Uint8Array(await input.arrayBuffer()),
      };
    }
    return null;
  }

  const bridgeFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : input;
    const url = new URL(rawUrl, location.href);

    // Tauri's IPC and custom protocol fetches must reach the original fetch untouched.
    const isPassthrough =
      url.protocol === 'ipc:' ||
      url.hostname === 'ipc.localhost' ||
      url.protocol === 'spikefile:' ||
      url.hostname === 'spikefile.localhost';
    if (isPassthrough) return originalFetch(input, init);

    if (url.protocol !== location.protocol || url.host !== location.host) {
      throw new TypeError('다른 출처로의 요청은 허용되지 않습니다.');
    }

    if (!url.pathname.startsWith('/api/')) {
      return originalFetch(input, init);
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) throw abortError();

    const method = (
      init?.method ??
      (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }

    const body = await readBody(input, init);
    if (signal?.aborted) throw abortError();

    let bodyBase64: string | null = null;
    if (body) {
      if (body.contentType && !headers.has('content-type')) {
        headers.set('content-type', body.contentType);
      }
      bodyBase64 = bytesToBase64(body.bytes);
    }

    const headerRecord: Record<string, string> = {};
    headers.forEach((value, key) => {
      headerRecord[key] = value;
    });

    const result = await new Promise<ApiResponse>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(abortError()));
      signal?.addEventListener('abort', onAbort, { once: true });
      runtime
        .invoke('api_request', {
          method,
          path: url.pathname + url.search,
          headers: headerRecord,
          bodyBase64,
        })
        .then(
          (value) => finish(() => resolve(value as ApiResponse)),
          (error: unknown) =>
            finish(() =>
              reject(error instanceof Error ? error : new Error(String(error))),
            ),
        );
    });

    const status = result.status;
    const noBody =
      method === 'HEAD' || status === 204 || status === 205 || status === 304;
    const bytes = noBody
      ? null
      : base64ToBytes(result.bodyBase64 ?? '');
    return new Response(bytes as unknown as BodyInit | null, {
      status,
      headers: result.headers ?? {},
    });
  };

  window.fetch = bridgeFetch as typeof window.fetch;
}

class QuietWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readyState = 0;
  bufferedAmount = 0;
  extensions = '';
  protocol = '';
  binaryType: BinaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    super();
    this.url = url;
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      const event = new Event('open');
      this.dispatchEvent(event);
      this.onopen?.(event);
    });
  }

  send(_data: string | ArrayBufferLike | Blob | ArrayBufferView): void {}

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const event = new CloseEvent('close', { code, reason, wasClean: true });
    this.dispatchEvent(event);
    this.onclose?.(event);
  }
}

export function installQuietEventsWebSocket(): void {
  const NativeWebSocket = window.WebSocket;
  if (!NativeWebSocket) return;
  window.WebSocket = new Proxy(NativeWebSocket, {
    construct(target, args) {
      const url = new URL(String(args[0]), location.href);
      if (url.pathname === '/api/v1/events') {
        return new QuietWebSocket(url.href);
      }
      return Reflect.construct(target, args);
    },
  }) as typeof WebSocket;
}
