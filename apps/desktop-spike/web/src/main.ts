import { installFetchBridge, installQuietEventsWebSocket } from './bridge';
import { createMockRuntime } from './mock';
import { mountPanel } from './panel';
import type { Invoke, SpikeRuntime } from './runtime';

async function start(): Promise<void> {
  const nativeFetch = window.fetch.bind(window);
  const isTauri =
    '__TAURI_INTERNALS__' in window || '__TAURI__' in window;
  let runtime: SpikeRuntime | null = null;

  if (isTauri) {
    const { invoke } = await import('@tauri-apps/api/core');
    runtime = {
      mock: false,
      invoke: invoke as unknown as Invoke,
      nativeFetch,
    };
  } else if (new URLSearchParams(location.search).get('mock') === '1') {
    runtime = createMockRuntime(nativeFetch);
  }

  if (runtime) {
    installFetchBridge(runtime);
    installQuietEventsWebSocket();
    mountPanel(runtime);
  }

  await import('../../../../web/src/main.tsx');
}

void start();
