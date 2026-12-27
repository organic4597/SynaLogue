// A small stand-in for the central registry and account service, for tests.
// It follows the published wire formats and checks every signature itself
// with Node's own Ed25519, independently of the server's code.
import crypto from 'node:crypto';
import http from 'node:http';

export const b64 = (data) => Buffer.from(data).toString('base64url');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
export const now = () => Math.floor(Date.now() / 1000);

export const publicKeyObject = (x) =>
  crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });

/** Parse a compact JWS; `verify(pub)` checks its EdDSA signature. */
export function parseJws(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('not a compact JWS');
  const [h, c, s] = parts;
  return {
    header: JSON.parse(Buffer.from(h, 'base64url')),
    claims: JSON.parse(Buffer.from(c, 'base64url')),
    verify: (x) =>
      crypto.verify(null, Buffer.from(`${h}.${c}`), publicKeyObject(x), Buffer.from(s, 'base64url')),
  };
}

export const rotationMessage = (serverId, oldKey, newKey) =>
  Buffer.from(`synalogue-key-rotation-v1\n${serverId}\n${oldKey}\n${newKey}`);

class Refusal extends Error {
  constructor(status, code, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const refuse = (status, code) => {
  throw new Refusal(status, code);
};

const only = (object, allowed, required = []) => {
  for (const key of Object.keys(object)) if (!allowed.includes(key)) refuse(400, 'bad_request');
  for (const key of required) if (object[key] === undefined) refuse(400, 'bad_request');
};

const randomId = (length) => {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(length), (b) => alphabet[b % alphabet.length]).join('');
};

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` }),
    );
  });

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });

function newSigningKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, kid: randomId(8), x: publicKey.export({ format: 'jwk' }).x };
}

export class FakeCentral {
  constructor() {
    this.accounts = new Map(); // name -> account
    this.servers = new Map(); // server id -> server
    this.registrations = new Map();
    this.codes = new Map();
    this.jtis = new Set();
    this.requests = []; // "METHOD path"
    this.authorizations = []; // parameters of each authorization request
    this.faults = []; // {match, kind}, each used once
    this.idpKey = newSigningKey();
    this.jwksFetches = 0;
    this.statesStatus = 'ok';
    this.down = false;
    /** origin -> where the test server really listens */
    this.routes = new Map();
    /** approve registrations for this account as soon as they are polled */
    this.autoApprove = null;
    this.tamper = null; // (claims, header) => signing mode
  }

  async start() {
    this.registry = await listen((req, res) => this.#serve(req, res, this.#registry));
    this.issuer = await listen((req, res) => this.#serve(req, res, this.#idp));
    this.registryUrl = this.registry.url;
    this.issuerUrl = this.issuer.url;
    return this;
  }

  close() {
    for (const s of [this.registry, this.issuer]) {
      s.server.closeAllConnections();
      s.server.close();
    }
  }

  account(name) {
    if (!this.accounts.has(name)) {
      this.accounts.set(name, {
        sub: crypto.randomUUID(),
        username: name,
        name: `${name} 님`,
        state: 'active',
        sgen: Date.now() - 100_000,
        cgen: 1,
        known: true,
      });
    }
    return this.accounts.get(name);
  }

  server() {
    return [...this.servers.values()].at(-1);
  }

  rotateSigningKey() {
    this.idpKey = newSigningKey();
  }

  fault(match, kind) {
    this.faults.push({ match, kind });
  }

  count(match) {
    return this.requests.filter((r) => r.startsWith(match)).length;
  }

  async #serve(req, res, handler) {
    const body = await readBody(req);
    const url = new URL(req.url, 'http://fake');
    const label = `${req.method} ${url.pathname}`;
    this.requests.push(label);
    const index = this.faults.findIndex((f) => label.startsWith(f.match));
    const fault = index >= 0 ? this.faults.splice(index, 1)[0] : null;
    const send = (status, value, headers = {}) => {
      if (fault?.kind === 'drop-after') return req.socket.destroy();
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(value === undefined ? '' : JSON.stringify(value));
    };
    try {
      if (this.down || fault?.kind === 'unavailable') refuse(503, 'unavailable');
      if (fault?.kind === 'rate_limited') {
        return send(429, { error: 'rate_limited', message: '잠시 후', time: now() }, { 'retry-after': '7' });
      }
      await handler.call(this, req, url, body, send, fault);
    } catch (error) {
      if (!(error instanceof Refusal)) console.error('fake central:', error);
      send(error.status ?? 500, { error: error.code ?? 'internal', message: `가짜 중앙: ${error.code}`, time: now() });
    }
  }

  // ----- registry ---------------------------------------------------------

  #signer(req, url, body) {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    let jws;
    try {
      jws = parseJws(token);
    } catch {
      refuse(401, 'invalid_signature');
    }
    const { header, claims } = jws;
    if (JSON.stringify(header) !== '{"alg":"EdDSA","typ":"synalogue-server+jwt"}') refuse(401, 'invalid_signature');
    const names = ['iss', 'aud', 'htm', 'htu', 'bsh', 'iat', 'exp', 'jti'];
    if (Object.keys(claims).sort().join() !== [...names].sort().join()) refuse(401, 'invalid_signature');
    if (claims.aud !== this.registryUrl || claims.htm !== req.method || claims.htu !== url.pathname) refuse(401, 'invalid_signature');
    if (claims.bsh !== b64(sha256(body))) refuse(401, 'invalid_signature');
    if (!(claims.exp > now() && claims.iat <= now() + 30 && claims.exp > claims.iat && claims.exp <= claims.iat + 60)) refuse(401, 'expired');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(claims.jti)) refuse(401, 'invalid_signature');
    let publicKey;
    let server = null;
    if (claims.iss.startsWith('key:')) publicKey = claims.iss.slice(4);
    else {
      server = this.servers.get(claims.iss);
      if (!server) refuse(401, 'invalid_signature');
      publicKey = server.public_key;
    }
    if (!jws.verify(publicKey)) refuse(401, 'invalid_signature');
    if (this.jtis.has(`${claims.iss} ${claims.jti}`)) refuse(401, 'replayed');
    this.jtis.add(`${claims.iss} ${claims.jti}`);
    return { publicKey, server };
  }

  async prove(origin, purpose, publicKey) {
    const local = this.routes.get(origin);
    if (!local) refuse(422, 'address_unreachable');
    const nonce = b64(crypto.randomBytes(32));
    const response = await fetch(`${local}/api/v1/central/proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose, nonce, origin, registry: this.registryUrl }),
    }).catch(() => refuse(422, 'address_unreachable'));
    if (response.status !== 200) refuse(422, 'address_proof_failed');
    const jws = parseJws((await response.json()).proof);
    const c = jws.claims;
    const good =
      JSON.stringify(jws.header) === '{"alg":"EdDSA","typ":"synalogue-proof+jwt"}' &&
      jws.verify(publicKey) &&
      Object.keys(c).sort().join() === 'aud,exp,iat,iss,nonce,origin,purpose' &&
      c.iss === `key:${publicKey}` && c.aud === this.registryUrl && c.purpose === purpose &&
      c.nonce === nonce && c.origin === origin && c.exp > now() && c.exp <= c.iat + 60;
    if (!good) refuse(422, 'address_proof_failed');
  }

  view(server) {
    const owner = this.accounts.get(server.owner);
    const ended =
      server.state === 'removed' ||
      (['suspended', 'rejected'].includes(server.state) && server.ends_at !== null && server.ends_at <= now());
    return {
      id: server.id, state: server.state, ends_at: server.ends_at, ended,
      end_mode: server.end_mode, reason: server.reason, name: server.name,
      description: server.description, language: server.language, origin: server.origin,
      public_key: server.public_key, listed: server.listed, hidden: false, hidden_reason: null,
      entry_conditions: server.entry_conditions, pending_review: { name: null, description: null },
      issuer: this.issuerUrl, client_id: server.id,
      owner: { sub: owner.sub, username: owner.username }, time: now(),
      something_new: 'responses may grow',
    };
  }

  async #registry(req, url, body, send, fault) {
    const { publicKey, server } = this.#signer(req, url, body);
    const input = body.length ? JSON.parse(body) : {};
    const path = url.pathname;
    let m;
    if (req.method === 'POST' && path === '/v1/registrations') {
      only(input, ['public_key', 'origin', 'name', 'description', 'language', 'listed', 'entry_conditions', 'recover_server_id'],
        ['public_key', 'origin', 'name']);
      if (server || input.public_key !== publicKey) refuse(401, 'invalid_signature');
      if (!/^https:\/\/[^/]+\.[^/]+$/.test(input.origin)) refuse(422, 'invalid_origin');
      if (!input.recover_server_id) {
        const made = [...this.servers.values()].find((s) => s.public_key === publicKey);
        if (made?.state === 'removed') refuse(409, 'key_in_use');
        if (made) return send(200, { status: 'registered', server_id: made.id });
      } else {
        const target = this.servers.get(input.recover_server_id);
        if (!target) refuse(404, 'not_found');
        if (target.public_key === publicKey) return send(200, { status: 'registered', server_id: target.id });
      }
      let registration = [...this.registrations.values()].find(
        (r) => r.publicKey === publicKey && ['waiting', 'approved', 'confirming', 'waiting_admin'].includes(r.status) && r.expires > now());
      if (!registration) {
        registration = { id: b64(crypto.randomBytes(32)), publicKey, status: 'waiting', expires: now() + 900, approver: null };
        this.registrations.set(registration.id, registration);
      }
      registration.input = input;
      return send(201, {
        registration_id: registration.id, user_code: 'TEST-2345',
        approval_url: `${this.registryUrl}/register/${registration.id}`,
        expires_at: registration.expires, interval: 1,
      });
    }
    if ((m = path.match(/^\/v1\/registrations\/([^/]+)(\/confirm)?$/))) {
      const r = this.registrations.get(m[1]);
      if (!r || r.publicKey !== publicKey) refuse(404, 'not_found');
      if (r.expires <= now() && !['registered', 'waiting_admin'].includes(r.status)) r.status = 'expired';
      if (req.method === 'GET') {
        if (r.status === 'waiting' && this.autoApprove) this.approve(r, this.autoApprove);
        return send(200, { status: r.status, approver: r.approver, expires_at: r.expires, server_id: r.serverId ?? null });
      }
      only(input, ['confirm', 'approver'], ['confirm']);
      if (input.confirm === false) {
        r.status = 'declined';
        return send(200, { status: 'declined' });
      }
      if (r.status === 'registered') return send(200, { status: 'registered', server_id: r.serverId });
      if (r.status === 'waiting_admin') return send(200, { status: 'waiting_admin' });
      if (!['approved', 'confirming'].includes(r.status)) refuse(409, 'not_allowed');
      if (input.approver !== r.approver) refuse(409, 'approver_changed');
      const recovering = r.input.recover_server_id;
      await this.prove(r.input.origin, recovering ? 'recover' : 'register', publicKey);
      if (recovering) {
        r.status = 'waiting_admin';
        return send(200, { status: 'waiting_admin' });
      }
      const i = r.input;
      const created = {
        id: randomId(10), state: 'pending', ends_at: null, end_mode: null, reason: null,
        name: i.name, description: i.description ?? '', language: i.language ?? 'ko', origin: i.origin,
        public_key: publicKey, listed: i.listed ?? false, entry_conditions: i.entry_conditions ?? [],
        owner: r.approver, secret: b64(crypto.randomBytes(32)),
      };
      this.servers.set(created.id, created);
      r.status = 'registered';
      r.serverId = created.id;
      const owner = this.accounts.get(r.approver);
      return send(200, {
        status: 'registered', server_id: created.id, state: 'pending', issuer: this.issuerUrl,
        client_id: created.id, client_secret: created.secret, owner: { sub: owner.sub, username: owner.username },
      });
    }

    if (!server) refuse(401, 'invalid_signature');
    if (req.method === 'DELETE' && path === '/v1/servers/self') {
      server.state = 'removed';
      server.ends_at = now();
      return send(204);
    }
    if (server.state === 'removed') refuse(403, 'removed');
    if (path === '/v1/servers/self') {
      if (req.method === 'PATCH') {
        only(input, ['name', 'description', 'language', 'listed', 'entry_conditions', 'origin']);
        if (input.origin) await this.prove(input.origin, 'address', server.public_key);
        Object.assign(server, input);
      }
      return send(200, this.view(server));
    }
    if (req.method === 'POST' && path === '/v1/servers/self/secret') {
      server.secret = b64(crypto.randomBytes(32));
      return send(200, { client_id: server.id, client_secret: server.secret });
    }
    if (req.method === 'POST' && path === '/v1/servers/self/reapply') {
      if (server.state !== 'rejected') refuse(409, 'not_allowed');
      Object.assign(server, { state: 'pending', ends_at: null, reason: null });
      return send(200, this.view(server));
    }
    if (req.method === 'POST' && path === '/v1/servers/self/keys') {
      only(input, ['new_public_key', 'old_signature', 'new_signature'], ['new_public_key', 'old_signature', 'new_signature']);
      const message = rotationMessage(server.id, server.public_key, input.new_public_key);
      const good = (key, signature) => crypto.verify(null, message, publicKeyObject(key), Buffer.from(signature, 'base64url'));
      if (!good(server.public_key, input.old_signature) || !good(input.new_public_key, input.new_signature)) refuse(401, 'invalid_signature');
      server.public_key = input.new_public_key;
      return send(200, this.view(server));
    }
    if (req.method === 'POST' && path === '/v1/account-states') {
      only(input, ['ids'], ['ids']);
      if (input.ids.length > 500) refuse(400, 'bad_request');
      const view = this.view(server);
      const block = { state: this.statesServerState ?? view.state, ends_at: view.ends_at, ended: view.ended, end_mode: view.end_mode, reason: view.reason };
      const status = view.ended ? 'ended' : this.statesStatus;
      const bySub = new Map([...this.accounts.values()].map((a) => [a.sub, a]));
      return send(200, {
        status, time: now(), synced_at: now() - (status === 'stale' ? 700 : 3), server: block,
        // Old values may come with a stale answer; they must not count.
        accounts: status === 'ended' ? [] : [...new Set(input.ids)].map((id) => {
          const a = bySub.get(id);
          return a?.known ? { id, state: a.state, sgen: a.sgen, cgen: a.cgen } : { id, state: 'unknown' };
        }),
      });
    }
    refuse(404, 'not_found');
  }

  approve(registration, name) {
    this.account(name);
    registration.status = 'approved';
    registration.approver = name;
  }

  /** The central administrator approves a lost-key recovery. */
  approveRecovery() {
    for (const r of this.registrations.values()) {
      if (r.status !== 'waiting_admin') continue;
      this.servers.get(r.input.recover_server_id).public_key = r.publicKey;
      r.status = 'registered';
      r.serverId = r.input.recover_server_id;
    }
  }

  // ----- account service (OpenID Connect) ---------------------------------

  async #idp(req, url, body, send) {
    const issuer = this.issuerUrl;
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(200, {
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['EdDSA'], scopes_supported: ['openid', 'profile'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === '/jwks') {
      this.jwksFetches += 1;
      const { kid, x } = this.idpKey;
      return send(200, { keys: [{ kty: 'OKP', crv: 'Ed25519', use: 'sig', alg: 'EdDSA', kid, x }] });
    }
    if (url.pathname === '/authorize') {
      const q = Object.fromEntries(url.searchParams);
      this.authorizations.push(q);
      const server = this.servers.get(q.client_id);
      const redirect = server && `${server.origin}/api/v1/oauth/central/callback`;
      const fine = server && q.redirect_uri === redirect && q.response_type === 'code' &&
        q.scope?.split(' ').includes('openid') && q.scope.split(' ').includes('profile') &&
        q.code_challenge_method === 'S256' && q.code_challenge && q.state && q.nonce;
      if (!fine) refuse(400, 'invalid_request');
      const account = this.account(q.as);
      const back = new URL(redirect);
      back.searchParams.set('state', q.state);
      back.searchParams.set('iss', issuer);
      // The account service gives no code to an account that is not active.
      if (account.state !== 'active' || (server.state === 'pending' && server.owner !== q.as && !this.letAnyoneIn)) back.searchParams.set('error', 'access_denied');
      else {
        const code = b64(crypto.randomBytes(32));
        const authTime = q.prompt === 'login' ? now() : now() - Number(q.auth_age ?? 0);
        this.codes.set(code, { q, account, authTime: q.auth_age && q.prompt === 'login' ? now() - Number(q.auth_age) : authTime });
        back.searchParams.set('code', code);
      }
      return send(303, undefined, { location: back.toString() });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(body.toString());
      let [id, secret] = [form.get('client_id'), form.get('client_secret')];
      const basic = req.headers.authorization?.match(/^Basic (.*)$/);
      if (basic) {
        [id, secret] = Buffer.from(basic[1], 'base64').toString().split(':').map((v) => decodeURIComponent(v));
      }
      const server = this.servers.get(id);
      const bad = (error, status = 400) => send(status, { error });
      if (!server || server.secret !== secret) return bad('invalid_client', 401);
      const grant = this.codes.get(form.get('code'));
      this.codes.delete(form.get('code'));
      if (!grant || grant.q.client_id !== id) return bad('invalid_grant');
      if (form.get('redirect_uri') !== grant.q.redirect_uri) return bad('invalid_grant');
      if (b64(sha256(form.get('code_verifier') ?? '')) !== grant.q.code_challenge) return bad('invalid_grant');
      return send(200, {
        access_token: b64(crypto.randomBytes(32)), token_type: 'Bearer', expires_in: 600,
        id_token: this.#idToken(id, grant),
      });
    }
    refuse(404, 'not_found');
  }

  #idToken(clientId, { q, account, authTime }) {
    let header = { alg: 'EdDSA', typ: 'JWT', kid: this.idpKey.kid };
    const claims = {
      iss: this.issuerUrl, sub: account.sub, aud: clientId, iat: now(), exp: now() + 300, nonce: q.nonce,
      auth_time: authTime, preferred_username: account.username, name: account.name,
      sgen: account.sgen, cgen: account.cgen,
    };
    const mode = this.tamper?.(claims, header) ?? 'eddsa';
    if (mode === 'none') header.alg = 'none';
    if (mode === 'hs256') header.alg = 'HS256';
    const input = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
    if (mode === 'none') return `${input}.`;
    if (mode === 'hs256') {
      const secret = this.servers.get(clientId).secret;
      return `${input}.${b64(crypto.createHmac('sha256', secret).update(input).digest())}`;
    }
    const key = mode === 'other-key' ? newSigningKey().privateKey : this.idpKey.privateKey;
    return `${input}.${b64(crypto.sign(null, Buffer.from(input), key))}`;
  }
}
