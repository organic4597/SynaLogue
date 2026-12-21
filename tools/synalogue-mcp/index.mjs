#!/usr/bin/env node
/**
 * SynaLogue MCP stdio-to-Streamable-HTTP adapter (zero dependencies, Node 20+).
 *
 * Bridges local or external MCP stdio clients (agy, Claude Code, Codex, OpenCode, etc.)
 * to a SynaLogue server's native Streamable HTTP `/mcp` endpoint.
 *
 * Environment variables:
 *   SYNALOGUE_URL                 Base URL of the SynaLogue server (e.g. https://synalogue.example.com)
 *   SYNALOGUE_AGENT_TOKEN         Bearer access token (syna_agt_...)
 *   SYNALOGUE_AGENT_REFRESH_TOKEN Optional rotating refresh token (syna_rft_...) for auto-refresh
 *   SYNALOGUE_ENROLLMENT_CODE     Optional one-time enrollment code (syna_enr_...) for initial bootstrap
 *   SYNALOGUE_ORIGIN_LABEL        Optional host/location label sent during enrollment exchange
 *   SYNALOGUE_TOKEN_FILE          Optional JSON file path (chmod 600) to persist rotated tokens
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';

const baseUrl = (process.env.SYNALOGUE_URL || '').trim().replace(/\/+$/, '');
if (!baseUrl) {
  process.stderr.write('[synalogue-mcp] ERROR: SYNALOGUE_URL environment variable is required.\n');
  process.exit(1);
}

const tokenFile = (process.env.SYNALOGUE_TOKEN_FILE || '').trim();
let accessToken = (process.env.SYNALOGUE_AGENT_TOKEN || '').trim();
let refreshToken = (process.env.SYNALOGUE_AGENT_REFRESH_TOKEN || '').trim();
const enrollmentCode = (process.env.SYNALOGUE_ENROLLMENT_CODE || '').trim();
const originLabel = (process.env.SYNALOGUE_ORIGIN_LABEL || '').trim();

function loadTokenFile() {
  if (!tokenFile || !existsSync(tokenFile)) return;
  try {
    const data = JSON.parse(readFileSync(tokenFile, 'utf8'));
    if (!accessToken && typeof data.access_token === 'string') {
      accessToken = data.access_token.trim();
    }
    if (!refreshToken && typeof data.refresh_token === 'string') {
      refreshToken = data.refresh_token.trim();
    }
  } catch (err) {
    process.stderr.write(`[synalogue-mcp] WARN: Failed to read ${tokenFile}: ${err.message}\n`);
  }
}

function saveTokenFile() {
  if (!tokenFile || !accessToken) return;
  try {
    mkdirSync(dirname(tokenFile), { recursive: true });
    writeFileSync(
      tokenFile,
      JSON.stringify(
        {
          access_token: accessToken,
          refresh_token: refreshToken || undefined,
          updated_at: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );
    chmodSync(tokenFile, 0o600);
  } catch (err) {
    process.stderr.write(`[synalogue-mcp] WARN: Failed to persist ${tokenFile}: ${err.message}\n`);
  }
}

let exchangeInFlight = null;
async function exchangeEnrollmentIfNeeded() {
  if (accessToken || !enrollmentCode) return;
  if (exchangeInFlight) return exchangeInFlight;
  exchangeInFlight = (async () => {
    try {
      const res = await fetch(`${baseUrl}/api/v1/agent-sessions/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollment_code: enrollmentCode,
          ...(originLabel ? { origin_label: originLabel } : {}),
        }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Enrollment exchange failed (${res.status}): ${text}`);
      }
      const data = await res.json();
      accessToken = data.access_token || '';
      refreshToken = data.refresh_token || '';
      saveTokenFile();
    } finally {
      exchangeInFlight = null;
    }
  })();
  return exchangeInFlight;
}

let refreshInFlight = null;
async function refreshAccessToken() {
  if (!refreshToken) return false;
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const res = await fetch(`${baseUrl}/api/v1/agent-sessions/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      if (!res.ok) {
        process.stderr.write(`[synalogue-mcp] Refresh failed (${res.status})\n`);
        return false;
      }
      const data = await res.json();
      if (typeof data.access_token === 'string' && data.access_token) {
        accessToken = data.access_token;
        if (typeof data.refresh_token === 'string' && data.refresh_token) {
          refreshToken = data.refresh_token;
        }
        saveTokenFile();
        return true;
      }
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function forwardMcp(payload) {
  if (!accessToken) {
    await exchangeEnrollmentIfNeeded();
  }
  if (!accessToken) {
    return {
      jsonrpc: '2.0',
      id: payload.id ?? null,
      error: {
        code: -32001,
        message: 'SYNALOGUE_AGENT_TOKEN (or SYNALOGUE_ENROLLMENT_CODE) is not configured.',
      },
    };
  }

  const doPost = () =>
    fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });

  let res = await doPost();
  if (res.status === 401 && refreshToken) {
    const ok = await refreshAccessToken();
    if (ok) {
      res = await doPost();
    }
  }

  if (!res.ok) {
    const text = await res.text();
    return {
      jsonrpc: '2.0',
      id: payload.id ?? null,
      error: {
        code: -32000,
        message: `SynaLogue /mcp HTTP ${res.status}: ${text.slice(0, 300)}`,
      },
    };
  }
  return res.json();
}

loadTokenFile();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` },
      }) + '\n',
    );
    return;
  }

  // JSON-RPC notifications have no `id` and expect no response.
  if (msg.id === undefined && typeof msg.method === 'string' && msg.method.startsWith('notifications/')) {
    return;
  }

  try {
    const reply = await forwardMcp(msg);
    if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify(reply) + '\n');
    }
  } catch (err) {
    if (msg.id !== undefined) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        }) + '\n',
      );
    }
  }
});
