// Real server, real PostgreSQL, real HTTP. Run through tests/central.sh.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FakeCentral, b64 } from './fake.mjs';

const { PG_CONTAINER, PG_HOST, PG_PASSWORD, SERVER_SECRET, BINARY } = process.env;
assert.ok(PG_CONTAINER && BINARY, 'run through tests/central.sh');

export const ORIGIN = 'https://notes.example.test';
export const PASSWORD = 'test-pass-long-password';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(check, what, timeout = 20000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

export function psql(db, query) {
  return execFileSync(
    'docker',
    ['exec', '-i', PG_CONTAINER, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db],
    { input: query, encoding: 'utf8' },
  ).trim();
}

/** A psql session that stays open, to hold a lock while requests arrive. */
export function psqlSession(db) {
  const child = spawn(
    'docker',
    ['exec', '-i', PG_CONTAINER, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  let out = '';
  child.stdout.on('data', (data) => (out += data));
  return {
    async run(query) {
      const mark = crypto.randomUUID();
      child.stdin.write(`${query}\n\\echo ${mark}\n`);
      await until(() => out.includes(mark), query);
    },
    end() {
      const closed = new Promise((resolve) => child.on('close', resolve));
      child.stdin.end();
      return closed;
    },
  };
}

export function dump(db) {
  return execFileSync('docker', ['exec', PG_CONTAINER, 'pg_dump', '-U', 'postgres', db], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

let databases = 0;
export function newDatabase(template = 'tpl') {
  const name = `t${process.pid}_${++databases}`;
  psql('postgres', `CREATE DATABASE ${name} TEMPLATE ${template};`);
  return name;
}

/** A browser: cookies by name, the CSRF header and the server's origin. */
export class Client {
  constructor(app, { cookies, program = false } = {}) {
    this.app = app;
    this.program = program;
    this.cookies = new Map(cookies);
    this.bearer = null;
  }

  get cookie() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  headers(extra = {}) {
    // Programs (agents, sync plugins) send neither of the browser headers.
    return {
      ...(this.program ? {} : { 'x-synalogue': '1', origin: ORIGIN }),
      ...(this.cookies.size ? { cookie: this.cookie } : {}),
      ...(this.bearer ? { authorization: `Bearer ${this.bearer}` } : {}),
      ...extra,
    };
  }

  async call(method, target, body, { headers, raw, base } = {}) {
    const json = body !== undefined && raw === undefined;
    const response = await fetch((base ?? this.app.url) + target, {
      method,
      redirect: 'manual',
      headers: this.headers({ ...(json ? { 'content-type': 'application/json' } : {}), ...headers }),
      body: raw ?? (json ? JSON.stringify(body) : undefined),
    });
    for (const set of response.headers.getSetCookie()) {
      const [pair, ...attributes] = set.split(';');
      const at = pair.indexOf('=');
      const [name, value] = [pair.slice(0, at), pair.slice(at + 1)];
      if (!value || attributes.some((a) => a.trim() === 'Max-Age=0')) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await response.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: response.status, data, location: response.headers.get('location'), headers: response.headers };
  }

  async ok(method, target, body, options) {
    const r = await this.call(method, target, body, options);
    assert.equal(r.status, 200, `${method} ${target} -> ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  }

  me() {
    return this.call('GET', '/api/v1/me');
  }

  /** The central sign-in the way a browser does it; returns the last redirect. */
  async centralLogin(who, { invite, extra = {}, url } = {}) {
    if (!url) url = (await this.ok('POST', '/api/v1/central/login', { invite })).url;
    return this.follow(url, who, extra);
  }

  /** Visit the account service as `who`, then come back to the server. */
  async follow(url, who, extra = {}) {
    const back = await this.authorize(url, who, extra);
    return this.call('GET', back.pathname + back.search);
  }

  async authorize(url, who, extra = {}) {
    const there = new URL(url);
    there.searchParams.set('as', who);
    for (const [k, v] of Object.entries(extra)) there.searchParams.set(k, v);
    const response = await fetch(there, { redirect: 'manual' });
    assert.equal(response.status, 303, `authorize -> ${response.status}`);
    const back = new URL(response.headers.get('location'));
    assert.equal(back.origin, ORIGIN);
    return back;
  }

  join(body = {}) {
    return this.call('POST', '/api/v1/central/join', body);
  }
}

export class App {
  constructor(db, central, dir, ports) {
    Object.assign(this, { db, central, dir, ports });
    this.url = `http://127.0.0.1:${ports.web}`;
    this.couch = `http://127.0.0.1:${ports.couch}`;
    this.log = '';
    this.env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DATABASE_URL: `postgres://synalogue_app:${PG_PASSWORD}@${PG_HOST}/${db}`,
      SYNALOGUE_DB_SERVER_SECRET: SERVER_SECRET,
      SYNALOGUE_ADDR: `127.0.0.1:${ports.web}`,
      SYNALOGUE_COUCH_ADDR: `127.0.0.1:${ports.couch}`,
      SYNALOGUE_COOKIE_SECURE: '0',
      SYNALOGUE_PUBLIC_ORIGIN: ORIGIN,
      SYNALOGUE_CENTRAL_DIR: path.join(dir, 'central'),
      SYNALOGUE_CENTRAL_URL: central.registryUrl,
      SYNALOGUE_ENV_FILE: path.join(dir, 'no-env-file'),
    };
    central.routes.set(ORIGIN, this.url);
  }

  static async start({ db = newDatabase(), central, env = {}, binary = BINARY, cwd } = {}) {
    central ??= await new FakeCentral().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synalogue-central-'));
    const app = new App(db, central, dir, { web: await freePort(), couch: await freePort() });
    Object.assign(app.env, env);
    Object.assign(app, { binary, cwd });
    await app.boot();
    return app;
  }

  async boot() {
    this.process = spawn(this.binary, [], { env: this.env, cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    this.process.stdout.on('data', (d) => (this.log += d));
    this.process.stderr.on('data', (d) => (this.log += d));
    await until(
      () => fetch(`${this.url}/api/v1/me`).then((r) => r.status === 401).catch(() => false),
      'the server',
    );
  }

  async halt() {
    if (this.process.exitCode !== null) return;
    const closed = new Promise((r) => this.process.once('exit', r));
    this.process.kill();
    await closed;
  }

  async stop() {
    await this.halt();
    this.central.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  sql(query) {
    return psql(this.db, query);
  }

  /** Run a terminal command; `input` answers its questions. */
  command(args, { input = '' } = {}) {
    const child = spawn(this.binary, ['central', ...args], { env: this.env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.stdin.end(input);
    const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out })));
    return { child, done, output: () => out };
  }

  async cli(...args) {
    return this.command(args).done;
  }

  async cliOk(...args) {
    const { code, out } = await this.cli(...args);
    assert.equal(code, 0, `central ${args.join(' ')}: ${out}`);
    return out;
  }

  /** `central register`, approved by `owner`, answered "예". */
  async register(owner = 'owner', args = []) {
    this.central.autoApprove = owner;
    const { code, out } = await this.command(['register', '--name', '테스트 작업실', ...args], { input: '예\n' }).done;
    this.central.autoApprove = null;
    assert.equal(code, 0, out);
    return out;
  }

  /** Approve the server at the registry and let this server learn it. A
   *  listed (public) server is open to anyone; a private one needs invites. */
  async activate({ listed = true } = {}) {
    Object.assign(this.central.server(), { state: 'active', listed });
    await this.cliOk('check');
  }

  async check() {
    return this.cliOk('check');
  }

  client(options) {
    return new Client(this, options);
  }

  /** A user of the old kind, created through the invite "dev-only". */
  async localUser(name) {
    const client = this.client();
    await client.ok('POST', '/api/v1/signup', {
      invite: 'dev-only', username: name, email: `${name}@example.test`, password: PASSWORD, display_name: name,
    });
    client.id = (await client.me()).data.id;
    return client;
  }

  async localLogin(name) {
    const client = this.client();
    const r = await client.call('POST', '/api/v1/login', { email: `${name}@example.test`, password: PASSWORD });
    return { client, ...r };
  }

  /** Join through central sign-in with no conditions in the way. */
  async member(who, body = {}, options = {}) {
    const client = this.client();
    const r = await client.centralLogin(who, options);
    if (r.location === '/#join') {
      const joined = await client.join(body);
      assert.equal(joined.data.status, 'joined', `join ${who}: ${JSON.stringify(joined.data)}`);
    } else {
      assert.equal(r.location, '/', `sign in ${who}: ${r.location}`);
    }
    client.id = (await client.me()).data.id;
    return client;
  }

  /** Make `client` an operator who has passed the second factor. */
  async operator(client) {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    this.sql(`UPDATE app.user_profiles SET operator=true WHERE user_id='${client.id}';`);
    this.env[`SYNALOGUE_TOTP_${client.id.replaceAll('-', '')}`] = secret;
    await this.halt();
    await this.boot();
    await client.ok('POST', '/api/v1/stepup/verify', { code: totp(secret) });
  }

  websocket(target, headers) {
    const socket = new WebSocket(this.url.replace('http', 'ws') + target, { headers: { origin: ORIGIN, ...headers } });
    const state = { socket, open: false, closed: false, messages: [] };
    socket.addEventListener('open', () => (state.open = true));
    socket.addEventListener('close', () => (state.closed = true));
    socket.addEventListener('error', () => (state.closed = true));
    socket.addEventListener('message', (m) => state.messages.push(m.data));
    return state;
  }
}

export function totp(base32, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...base32].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const mac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export const pkce = () => {
  const verifier = b64(crypto.randomBytes(48));
  return { verifier, challenge: b64(crypto.createHash('sha256').update(verifier).digest()) };
};
