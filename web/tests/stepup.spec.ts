// Operator per-session TOTP step-up API tests.
// Server: http://127.0.0.1:39743/api/v1/ with header X-SynaLogue: 1.
// Seeded operator: operator2@example.test / test-pass-long-password, env secret per UUID:
//   SYNALOGUE_TOTP_<uuid without dashes> = MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U
import { createHmac } from "node:crypto";
import { expect, request, test, type APIRequestContext } from "@playwright/test";

const API_OPTS = { baseURL: "http://127.0.0.1:39743/api/v1/", extraHTTPHeaders: { "X-SynaLogue": "1" } };
const OPERATOR_EMAIL = "operator2@example.test";
const PASSWORD = "test-pass-long-password";
const SECRET = "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_MS = 30_000;

function decodeBase32(input: string): Buffer {
  const cleaned = input.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid Base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function generateTotp(step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", decodeBase32(SECRET)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

const currentStep = () => Math.floor(Date.now() / STEP_MS);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Replay protection rejects a step already used in another session, so successes here always
// move to a step this file has not consumed yet.
let lastStep = -1;
async function freshCode(): Promise<string> {
  while (currentStep() <= lastStep) await sleep(250);
  lastStep = currentStep();
  return generateTotp(lastStep);
}

function invalidCode(): string {
  const step = currentStep();
  const valid = new Set([generateTotp(step - 1), generateTotp(step), generateTotp(step + 1)]);
  for (let n = 111111; n <= 999999; n += 137) {
    const candidate = String(n);
    if (!valid.has(candidate)) return candidate;
  }
  return "000000";
}

async function login(ctx: APIRequestContext) {
  const res = await ctx.post("login", { data: { email: OPERATOR_EMAIL, password: PASSWORD } });
  expect(res.ok(), await res.text()).toBeTruthy();
}

// Support-test helper: call on a context already logged in as an operator configured with SECRET.
// A 409 means the TOTP step was consumed elsewhere; wait for the next step and retry once.
export async function verifyOtp(ctx: APIRequestContext) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await ctx.post("stepup/verify", { data: { code: generateTotp(currentStep()) } });
    if (res.ok()) return;
    const body = await res.text();
    if (attempt === 1 || res.status() !== 409) expect(res.ok(), body).toBeTruthy();
    await sleep(STEP_MS - (Date.now() % STEP_MS) + 250);
  }
}

test.describe.serial("operator TOTP step-up", () => {
  test("non-operators are denied", async () => {
    const ctx = await request.newContext(API_OPTS);
    try {
      const username = `sup${Date.now().toString(36)}`;
      const signup = await ctx.post("signup", {
        data: {
          email: `${username}@example.test`,
          username,
          display_name: "비운영자",
          password: PASSWORD,
          invite: "dev-only",
        },
      });
      expect(signup.ok(), await signup.text()).toBeTruthy();
      const status = await (await ctx.get("stepup/status")).json();
      expect(status).toMatchObject({ operator: false, required: false, verified: false });
      expect((await ctx.post("stepup/verify", { data: { code: "123456" } })).status()).toBe(403);
      expect((await ctx.post("stepup/revoke")).status()).toBe(403);
    } finally {
      await ctx.dispose();
    }
  });

  test("verify is 10 minutes, per-session, replay-safe, and revocable", async () => {
    const [a, b] = await Promise.all([request.newContext(API_OPTS), request.newContext(API_OPTS)]);
    try {
      await Promise.all([login(a), login(b)]);
      const before = await (await a.get("stepup/status")).json();
      expect(before).toMatchObject({ operator: true, required: true, verified: false, configured: true });
      expect((await a.post("stepup/verify", { data: { code: invalidCode() } })).status()).toBe(400);

      const code = await freshCode();
      const grantedRes = await a.post("stepup/verify", { data: { code } });
      expect(grantedRes.ok(), await grantedRes.text()).toBeTruthy();
      const granted = await grantedRes.json();
      expect(granted.verified).toBe(true);
      expect(granted.remaining_seconds).toBeGreaterThan(590);
      expect(granted.remaining_seconds).toBeLessThanOrEqual(600);

      expect((await (await a.get("stepup/status")).json()).verified).toBe(true);
      expect((await (await b.get("stepup/status")).json()).verified).toBe(false);
      expect((await b.post("stepup/verify", { data: { code } })).status()).toBe(409);

      expect((await a.post("stepup/revoke")).ok()).toBeTruthy();
      expect((await (await a.get("stepup/status")).json()).verified).toBe(false);
    } finally {
      await Promise.all([a.dispose(), b.dispose()]);
    }
  });

  test("five failures lock verification", async () => {
    test.setTimeout(60_000);
    const ctx = await request.newContext(API_OPTS);
    try {
      await login(ctx);
      const granted = await ctx.post("stepup/verify", { data: { code: await freshCode() } });
      expect(granted.ok(), await granted.text()).toBeTruthy();

      const code = invalidCode();
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        statuses.push((await ctx.post("stepup/verify", { data: { code } })).status());
      }
      expect(statuses.slice(0, 4)).toEqual([400, 400, 400, 400]);
      expect(statuses[4]).toBe(429);
      expect((await ctx.post("stepup/verify", { data: { code: generateTotp(currentStep()) } })).status()).toBe(429);

      const status = await (await ctx.get("stepup/status")).json();
      expect(status.locked).toBe(true);
      expect(status.retry_after_seconds).toBeGreaterThan(0);
    } finally {
      await ctx.dispose();
    }
  });
});

test('실제 운영 및 지원 래퍼가 추가 인증 없이 차단',async({page})=>{
 await page.goto('http://127.0.0.1:39743/');
 await page.locator('input[name=email]').fill('operator2@example.test');
 await page.locator('input[name=password]').fill('test-pass-long-password');
 await page.getByRole('button',{name:'로그인',exact:true}).click();
 await expect(page.getByRole('heading',{name:'홈',level:1})).toBeVisible();
 await expect.poll(()=>page.request.get('http://127.0.0.1:39743/api/v1/probe/support').then(r=>r.status())).toBe(403);
 await expect.poll(()=>page.request.get('http://127.0.0.1:39743/api/v1/probe/operator').then(r=>r.status())).toBe(403);
});
