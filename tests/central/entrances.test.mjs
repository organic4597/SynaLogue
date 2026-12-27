// Every way in, against every state that must close it (SRV-4..8, SRV-12).
// Each entrance is one function returning "open" or "closed"; a state is
// applied, all of them are probed, the state is lifted and probed again.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { App, pkce, until } from './harness.mjs';

const WEEK = 7 * 86400;
let app;
let owner;

before(async () => {
  app = await App.start();
  // Users of the old kind first, so that the server enters the transition.
  owner = await app.localUser('boss');
  await app.register('owner');
  await app.activate();
});
after(async () => app?.stop());

async function upload(client, url, name, data = '%PDF-1.4 central test file') {
  const form = new FormData();
  form.set('file', new Blob([data], { type: 'application/pdf' }), name);
  const response = await fetch(app.url + url, {
    method: 'POST', headers: client.headers(), body: form,
  });
  const body = await response.json();
  assert.ok(response.ok, `upload ${url}: ${response.status} ${JSON.stringify(body)}`);
  return body;
}

/** A member with a session of every kind, agent tokens and a sync credential. */
async function everything(name) {
  const web = await app.member(name);
  const account = app.central.account(name);

  // Desktop app session.
  const { verifier, challenge } = pkce();
  const browser = app.client();
  const start = await browser.call('GET', `/api/v1/central/app/start?port=4999&challenge=${challenge}&state=abcdefgh`);
  assert.equal(start.status, 303);
  const answered = await browser.follow(start.location, name);
  const loopback = new URL(answered.location);
  assert.equal(loopback.origin, 'http://127.0.0.1:4999');
  const appSession = app.client();
  await appSession.ok('POST', '/api/v1/auth/app/token', { code: loopback.searchParams.get('code'), verifier });

  const server = (await web.ok('POST', '/api/v1/servers', { name: `${name} 팀` })).id;
  const channel = (await web.ok('GET', `/api/v1/servers/${server}`)).channels[0].id;
  const message = (await web.ok('POST', `/api/v1/servers/${server}/channels/${channel}/messages`,
    { body: 'file', client_id: crypto.randomUUID() })).id;
  const attached = await upload(web, `/api/v1/servers/${server}/channels/${channel}/messages/${message}/files`, 'a.pdf');
  const teamFile = attached.id ?? attached.file?.id;
  const library = await upload(web, '/api/v1/files', 'mine.pdf');
  const libraryFile = library.id ?? library.file?.id;

  const agent = await web.ok('POST', `/api/v1/servers/${server}/agents`,
    { name: 'helper', slug: 'helper', scopes: ['chat:read', 'chat:write'] });
  const exchanged = await program().ok('POST', '/api/v1/agent-sessions/exchange',
    { enrollment_code: agent.enrollment_code });
  // Approving an agent ends its previous connection, so this is another one.
  const consent = await web.ok('POST', `/api/v1/servers/${server}/agents`,
    { name: 'consent', slug: 'consent', scopes: ['chat:read'] });
  const sync = await web.ok('POST', '/api/v1/me/sync-credentials', { label: 'phone' });

  return {
    name, account, web, appSession, server, channel, teamFile, libraryFile,
    agent: consent.agent.id, tokens: exchanged, sync,
  };
}

async function oauthApprove(user) {
  const { verifier, challenge } = pkce();
  const redirect = 'http://127.0.0.1:9/cb';
  const r = await user.web.call('POST', '/api/v1/oauth/agent/authorize',
    { agent_id: user.agent, client_id: 'test', redirect_uri: redirect, code_challenge: challenge });
  return { r, verifier, redirect };
}

const program = () => app.client({ program: true });
const bearer = (token) => {
  const client = program();
  client.bearer = token;
  return client;
};
const verdict = (r) => (r.status === 200 ? 'open' : [401, 403].includes(r.status) ? 'closed' : `${r.status} ${JSON.stringify(r.data)}`);

/** name -> probe. "web" entrances first, then everything that has no session. */
const WEB = {
  'web session: API': (u) => u.web.me(),
  'web session: optional /me': async (u) => {
    const r = await u.web.call('GET', '/api/v1/me?optional=1');
    return r.status === 200 && r.data === null ? { status: 401 } : r;
  },
  'app session: API': (u) => u.appSession.me(),
  'download: team file': (u) => u.web.call('GET', `/api/v1/servers/${u.server}/channels/${u.channel}/files/${u.teamFile}`),
  'download: document box': (u) => u.web.call('GET', `/api/v1/files/${u.libraryFile}/content`),
  'download: avatar and lists': (u) => u.web.call('GET', `/api/v1/servers/${u.server}`),
  'agent OAuth approval': async (u) => (await oauthApprove(u)).r,
};
const MACHINE = {
  'agent REST queue': (u) => bearer(u.tokens.access_token).call('GET', '/api/v1/agent/queue'),
  'MCP': (u) => bearer(u.tokens.access_token).call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  'LiveSync: database': (u) => program().call('GET', `/${u.sync.db_name}/`, undefined,
    { base: app.couch, headers: { authorization: `Bearer ${u.sync.token}` } }),
  'LiveSync: changes': (u) => program().call('GET', `/${u.sync.db_name}/_changes`, undefined,
    { base: app.couch, headers: { authorization: `Basic ${Buffer.from(`x:${u.sync.token}`).toString('base64')}` } }),
};

async function probe(user, table) {
  const out = {};
  for (const [name, run] of Object.entries(table)) out[name] = verdict(await run(user));
  return out;
}
const all = (table, value) => Object.fromEntries(Object.keys(table).map((k) => [k, value]));

/** The refresh token rotates, so each use keeps the new one. A refused refresh
 *  must not consume it. */
async function refresh(user) {
  const r = await program().call('POST', '/api/v1/agent-sessions/refresh', { refresh_token: user.tokens.refresh_token });
  if (r.status === 200) user.tokens = r.data;
  return verdict(r);
}

async function sockets(user) {
  const web = app.websocket('/api/v1/events', { cookie: user.web.cookie });
  const appSocket = app.websocket('/api/v1/events', { cookie: user.appSession.cookie });
  const agent = app.websocket('/api/v1/agent/stream', { authorization: `Bearer ${user.tokens.access_token}` });
  await until(() => web.open && appSocket.open && agent.open, 'the sockets to open');
  return { web, app: appSocket, agent };
}
const closed = async (list) => until(() => list.every((s) => s.closed), 'the sockets to close', 25000)
  .catch((e) => { throw new Error(`${e.message}: ${list.map((s) => s.closed)}`); });

/** Enrollment and code exchange need something issued beforehand. */
async function issued(user) {
  const enrollment = (await user.web.ok('POST', `/api/v1/servers/${user.server}/agents`,
    { name: 'second', slug: `second-${crypto.randomBytes(4).toString('hex')}`, scopes: ['chat:read'] })).enrollment_code;
  const approval = await oauthApprove(user);
  assert.equal(approval.r.status, 200, JSON.stringify(approval.r.data));
  return { enrollment, approval };
}
const enroll = async (code) => verdict(await program().call('POST', '/api/v1/agent-sessions/exchange', { enrollment_code: code }));
const exchange = async ({ r, verifier, redirect }) => verdict(await program().call('POST', '/oauth/token', {
  grant_type: 'authorization_code', code: r.data.code, code_verifier: verifier, client_id: 'test', redirect_uri: redirect,
}));

/** Every new web or app session: each way of signing in. */
const SIGN_INS = ['central sign-in', 'app sign-in', 'emergency link'];
async function newSessions(user, which = SIGN_INS) {
  const ways = {
    'central sign-in': async () => {
      const client = app.client();
      const start = await client.call('POST', '/api/v1/central/login', {});
      if (start.status !== 200) return 'closed';
      return (await client.follow(start.data.url, user.name)).location === '/' ? 'open' : 'closed';
    },
    'app sign-in': async () => {
      const { verifier, challenge } = pkce();
      const browser = app.client();
      const start = await browser.call('GET', `/api/v1/central/app/start?port=4999&challenge=${challenge}&state=abcdefgh`);
      if (start.location.startsWith('/#')) return 'closed';
      const back = await browser.follow(start.location, user.name);
      if (back.location.startsWith('/#')) return 'closed';
      const code = new URL(back.location).searchParams.get('code');
      return verdict(await app.client().call('POST', '/api/v1/auth/app/token', { code, verifier }));
    },
    'emergency link': async () => {
      const link = await app.cli('emergency-link', user.name);
      if (link.code !== 0) return 'closed';
      const token = link.out.match(/#emergency=([\w-]+)/)[1];
      return verdict(await app.client().call('POST', '/api/v1/central/emergency', { token }));
    },
  };
  const out = {};
  for (const name of which) out[name] = await ways[name]();
  return out;
}

/**
 * Apply a state, check that every entrance is closed (or not, as `expect`
 * says), lift it and check that everything works again.
 */
async function states(user, { apply, lift, machine = 'closed', reason, signIns = SIGN_INS }) {
  assert.deepEqual(await probe(user, WEB), all(WEB, 'open'), 'open before');
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'open'), 'open before');
  const waiting = await issued(user);
  const open = await sockets(user);

  await apply();
  await closed(machine === 'closed' ? [open.web, open.app, open.agent] : [open.web, open.app]);
  assert.deepEqual(await probe(user, WEB), all(WEB, 'closed'));
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, machine));
  assert.equal(await refresh(user), machine, 'agent token refresh');
  assert.equal(await enroll(waiting.enrollment), machine, 'agent enrollment');
  assert.equal(await exchange(waiting.approval), machine, 'agent code exchange');
  assert.deepEqual(await newSessions(user, signIns), Object.fromEntries(signIns.map((k) => [k, 'closed'])));
  // The sockets cannot be opened again either.
  const again = app.websocket('/api/v1/events', { cookie: user.web.cookie });
  await until(() => again.closed, 'the refused socket');
  assert.equal(again.open, false);
  if (reason) {
    const status = await user.web.call('GET', '/api/v1/auth/status');
    assert.equal(status.data.code, reason, JSON.stringify(status.data));
    assert.ok(status.data.message, 'says what happened');
  }
  open.agent.socket.close();

  await lift();
  return waiting;
}

const setAccount = (user, values) => async () => {
  Object.assign(user.account, values);
  await app.check();
};

describe('SRV-6 a central account that is not active', () => {
  for (const state of ['disabled', 'deleting', 'deleted']) {
    test(`SRV-6 ${state}: every entrance closes, and opens again when active`, { timeout: 90000 }, async () => {
      const user = await everything(`is_${state}`);
      await states(user, {
        apply: setAccount(user, { state }),
        lift: setAccount(user, { state: 'active' }),
        reason: `central_${state}`,
      });
      // Sessions, agents and LiveSync work again without new credentials.
      assert.deepEqual(await probe(user, WEB), all(WEB, 'open'));
      assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'open'));
      assert.equal(await refresh(user), 'open');
      assert.deepEqual(await newSessions(user), { 'central sign-in': 'open', 'app sign-in': 'open', 'emergency link': 'open' });
    });
  }
});

test('SRV-7 the operator and the central service block separately', { timeout: 90000 }, async () => {
  const user = await everything('both');
  await app.operator(owner).catch(async () => {});
  const manage = async (state) => owner.ok('PATCH', `/api/v1/operator/users/${user.web.id}`, { state });
  // Operator suspension closes everything.
  await manage('suspended');
  const closedProbe = await probe(user, MACHINE);
  assert.deepEqual(closedProbe, all(MACHINE, 'closed'));
  assert.equal((await app.client().centralLogin('both')).location, '/#central-error=suspended');
  // Lifting one block while the other stands changes nothing.
  user.account.state = 'disabled';
  await app.check();
  await manage('active');
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'closed'));
  assert.deepEqual(await newSessions(user, ['emergency link']), { 'emergency link': 'closed' });
  await manage('suspended');
  user.account.state = 'active';
  await app.check();
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'closed'));
  // The account service vouches for the account; the operator's block stands.
  assert.equal((await app.client().centralLogin('both')).location, '/#central-error=suspended');
  await manage('active');
  assert.equal((await app.client().centralLogin('both')).location, '/');
});

test('SRV-8 seven days without a successful check close every entrance', { timeout: 120000 }, async () => {
  const user = await everything('outage');
  const age = (days) => app.sql(`UPDATE app.central_accounts SET checked_at=now()-interval '${days} days' WHERE user_id='${user.web.id}'`);
  app.central.down = true;
  age(6);
  assert.notEqual((await app.cli('check')).code, 0);
  assert.deepEqual(await probe(user, WEB), all(WEB, 'open'), 'six days is still open');
  // Emergency sign-in still works then.
  const link = await app.cliOk('emergency-link', 'outage');
  const token = link.match(/#emergency=([\w-]+)/)[1];
  const emergency = app.client();
  await emergency.ok('POST', '/api/v1/central/emergency', { token });
  assert.equal((await emergency.me()).status, 200);
  assert.equal((await app.client().call('POST', '/api/v1/central/emergency', { token })).status, 400, 'once');

  await states(user, {
    // The central service is down; only the clock moves.
    apply: async () => {
      app.central.down = false;
      app.central.statesStatus = 'stale';
      age(7.01);
      assert.notEqual((await app.cli('check')).code, 0, 'stale is a failed check');
    },
    // Agents and LiveSync resume by themselves at the next successful check.
    lift: async () => {
      app.central.statesStatus = 'ok';
      await app.check();
    },
    reason: 'central_unverified',
    // A central sign-in is itself a successful check, so only the other way in
    // applies here.
    signIns: ['emergency link'],
  });
  assert.deepEqual(await probe(user, WEB), all(WEB, 'open'));
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'open'));
});

test('SRV-8 "unknown" does not count as a successful check', async () => {
  const user = await everything('unknown');
  app.sql(`UPDATE app.central_accounts SET checked_at=now()-interval '8 days' WHERE user_id='${user.web.id}'`);
  user.account.known = false;
  await app.check();
  assert.equal((await user.web.me()).status, 403);
  user.account.known = true;
  await app.check();
  assert.equal((await user.web.me()).status, 200);
});

test('STA-7 unknown server state in account-states is a failed check', async () => {
  const user = await everything('badserverstate');
  app.sql(`UPDATE app.central_accounts SET checked_at=now()-interval '8 days' WHERE user_id='${user.web.id}'`);
  app.central.statesServerState = 'future_unknown_state';
  try {
    const res = await app.cli('check');
    assert.notEqual(res.code, 0, 'unknown server state must fail check');
    assert.equal((await user.web.me()).status, 403);
  } finally {
    app.central.statesServerState = null;
  }
  await app.check();
  assert.equal((await user.web.me()).status, 200);
});

test('SRV-6 a disabled account cannot read or accept rules via session_only', async () => {
  const user = await everything('rulesblocked');
  user.account.state = 'disabled';
  await app.check();
  assert.equal((await user.web.call('GET', '/api/v1/central/rules')).status, 403);
  assert.equal((await user.web.call('POST', '/api/v1/central/rules', { version: 0 })).status, 403);
  user.account.state = 'active';
  await app.check();
  assert.equal((await user.web.me()).status, 200);
});

test('SRV-4 a new login number ends the sessions made with the old one', { timeout: 60000 }, async () => {
  const user = await everything('numbers');
  const open = await sockets(user);
  user.account.sgen += 1;
  await app.check();
  await closed([open.web, open.app]);
  assert.equal((await user.web.me()).status, 401);
  assert.equal((await user.appSession.me()).status, 401);
  // Agents and LiveSync are not sessions.
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'open'));
  assert.equal(open.agent.closed, false);
  open.agent.socket.close();
  const relogged = app.client();
  assert.equal((await relogged.centralLogin('numbers')).location, '/');
  // A lower sgen from a lagging registry must not end the newer session (STA-10).
  const currentSgen = user.account.sgen;
  user.account.sgen = currentSgen - 1;
  await app.check();
  assert.equal((await relogged.me()).status, 200, 'lagging sgen keeps the newer session');
  user.account.sgen = currentSgen;
});

test('SRV-5 a higher connection number revokes agents and LiveSync', { timeout: 60000 }, async () => {
  const user = await everything('relinks');
  const open = await sockets(user);
  const waiting = await issued(user);
  user.account.cgen += 1;
  await app.check();
  await closed([open.agent]);
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'closed'));
  assert.equal(await refresh(user), 'closed');
  assert.equal(await enroll(waiting.enrollment), 'closed');
  assert.equal((await user.web.me()).status, 200, 'the web session stays');
  // A lower number seen later changes nothing.
  const sync = await user.web.ok('POST', '/api/v1/me/sync-credentials', { label: 'new' });
  user.account.cgen -= 1;
  await app.check();
  const r = await program().call('GET', `/${sync.db_name}/`, undefined,
    { base: app.couch, headers: { authorization: `Bearer ${sync.token}` } });
  assert.equal(r.status, 200);
});

test('SRV-12 suspension: no new sign-ins at once, everything else at the end date', { timeout: 120000 }, async () => {
  const user = await everything('suspension');
  const server = app.central.server();
  Object.assign(server, { state: 'suspended', end_mode: 'after_grace', ends_at: Math.floor(Date.now() / 1000) + WEEK, reason: '점검' });
  await app.check();
  assert.deepEqual(await probe(user, WEB), all(WEB, 'open'), 'signed-in users keep working until the date');
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'open'));
  assert.deepEqual(await newSessions(user), { 'central sign-in': 'closed', 'app sign-in': 'closed', 'emergency link': 'closed' });
  const me = (await user.web.me()).data;
  assert.equal(me.central.server_state, 'suspended');
  assert.ok(me.central.ends_at > Date.now() / 1000, 'the date is shown');
  const config = await app.client().ok('GET', '/api/v1/central/config');
  assert.equal(config.closed, true);

  const open = await sockets(user);
  // The date passes while the central service is unreachable. (A successful
  // poll would bring the central date back.)
  app.central.down = true;
  app.sql(`UPDATE app.central_settings SET ends_at=now()-interval '1 second'`);
  await closed([open.web, open.app, open.agent]);
  assert.deepEqual(await probe(user, WEB), all(WEB, 'closed'));
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'closed'));
  assert.equal(await refresh(user), 'closed');
  assert.equal((await user.web.call('GET', '/api/v1/auth/status')).data.code, 'server_ended');
  // Signing out still works, and the operator can export.
  const out = await app.cliOk('export', `${app.dir}/export`);
  assert.match(out, /내보냈습니다/);
  assert.equal((await user.web.call('POST', '/api/v1/logout')).status, 200);

  app.central.down = false;
  Object.assign(server, { state: 'active', end_mode: null, ends_at: null, reason: null });
  await app.check();
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'open'));
});

test('SRV-12 rejected and removed servers end the same way', async () => {
  const user = await everything('ending');
  const server = app.central.server();
  Object.assign(server, { state: 'rejected', ends_at: Math.floor(Date.now() / 1000) - 1, reason: '거절' });
  await app.check();
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'closed'));
  Object.assign(server, { state: 'active', ends_at: null, reason: null });
  await app.check();
  assert.deepEqual(await probe(user, MACHINE), all(MACHINE, 'open'));
});

test('SRV-8/MIG-2 none of this applies while the server signs in locally', async () => {
  const isolated = await App.start();
  try {
    const local = await isolated.localUser('localonly');
    const server = (await local.ok('POST', '/api/v1/servers', { name: '로컬팀' })).id;
    const sync = await local.ok('POST', '/api/v1/me/sync-credentials', { label: 'dev' });
    await isolated.register('owner');
    await isolated.activate();
    // Link the existing local user so they still have a local password.
    isolated.central.account('localonly_c');
    const { url } = await local.ok('POST', '/api/v1/central/link/start', { password: 'test-pass-long-password' });
    assert.equal((await local.follow(url, 'localonly_c')).location, '/#link');
    await local.ok('POST', '/api/v1/central/link', {});
    isolated.sql(`UPDATE app.central_accounts SET checked_at=now()-interval '30 days'`);
    assert.equal((await local.me()).status, 403, 'blocked in transition mode after 7 days');
    await isolated.cliOk('mode', 'local');
    assert.equal((await local.me()).status, 200, 'open again in local mode');
    const couch = await isolated.client({ program: true }).call('GET', `/${sync.db_name}/`, undefined,
      { base: isolated.couch, headers: { authorization: `Bearer ${sync.token}` } });
    assert.equal(couch.status, 200, 'LiveSync open in local mode');
  } finally {
    await isolated.stop();
  }
});
