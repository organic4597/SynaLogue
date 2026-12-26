export type InvokeOptions = { headers?: Record<string, string> };
export type Invoke = (cmd: string, args?: unknown, options?: InvokeOptions) => Promise<unknown>;

export type SpikeRuntime = {
  mock: boolean;
  invoke: Invoke;
  // Original fetch, bypassing the /api bridge, for the spikefile custom protocol.
  nativeFetch: typeof fetch;
};

export function spikefileUrl(name: string): string {
  const windows =
    /Windows/i.test(navigator.userAgent) || /^Win/i.test(navigator.platform);
  const encoded = encodeURIComponent(name);
  // Tauri 2 custom protocol origins: http://<scheme>.localhost on Windows/Android,
  // <scheme>://localhost on macOS/Linux/iOS.
  return windows
    ? `http://spikefile.localhost/${encoded}`
    : `spikefile://localhost/${encoded}`;
}
