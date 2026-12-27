// What the server accepts as a sign-in (SRV), and moving an existing account
// over to the central one (MIG).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { App, PASSWORD, pkce, sleep } from './harness.mjs';

let app;
let boss;
/** Accounts from before central sign-in; new ones cannot be made afterwards. */
const old = {};

before(async () => {
  app = await App.start();
  boss = await app.localUser('boss');
  for (const name of ['carol', 'erin', 'frank', 'gina', 'writer']) old[name] = await app.localUser(name);
  app.sql(`UPDATE app.user_profiles SET operator=true WHERE user_id='${boss.id}'`);
  await app.register('owner');
  await app.activate();
});
after(async () => app?.stop());

const failedAt = (code) => `/#central-error=${code}`;
const session = (client) => client.cookies.get('syna');
const sessions = () => Number(app.sql('SELECT count(*) FROM app.auth_sessions'));
const tickets = () => Number(app.sql('SELECT count(*) FROM app.central_tickets'));
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function refused(who, expected = failedAt('failed')) {
  const client = app.client();
  const before = [sessions(), tickets()];
  const r = await client.centralLogin(who);
  assert.equal(r.location, expected);
  assert.equal(session(client), undefined);
  assert.deepEqual([sessions(), tickets()], before, 'nothing was made');
}

test('SRV-2/GEN-5 the request is a code flow with state, nonce and PKCE S256', async () => {
  await app.member('flow');
  const q = app.central.authorizations.at(-1);
  assert.equal(q.response_type, 'code');
  assert.equal(q.code_challenge_method, 'S256');
  assert.equal(q.scope.split(' ').sort().join(' '), 'openid profile');
  for (const key of ['state', 'nonce', 'code_challenge']) assert.ok(q[key].length >= 43, key);
  assert.equal(q.prompt, undefined);
  assert.ok(q.max_age === undefined || Number(q.max_age) >= 60);
});

describe('SRV-1 a token that is not exactly right makes no session', () => {
  const cases = {
    'no signature (alg none)': () => 'none',
    'an HMAC made with the client secret': () => 'hs256',
    'another key': () => 'other-key',
    'another issuer': (c) => void (c.iss = 'https://evil.example.test'),
    'another audience': (c) => void (c.aud = 'someoneelse'),
    'an extra audience': (c) => void (c.aud = [c.aud, 'someoneelse']),
    'an expired token': (c) => void ((c.exp = nowSeconds() - 120), (c.iat = nowSeconds() - 420)),
    'another nonce': (c) => void (c.nonce = 'x'.repeat(43)),
    'no nonce': (c) => void delete c.nonce,
    'no account id': (c) => void delete c.sub,
    'no login number': (c) => void delete c.sgen,
    'no connection number': (c) => void delete c.cgen,
  };
  for (const [name, tamper] of Object.entries(cases)) {
    test(`SRV-1 ${name}`, async () => {
      app.central.tamper = tamper;
      try {
        await refused('mallory');
      } finally {
        app.central.tamper = null;
      }
    });
  }

  test('SRV-1 a new signing key is fetched, but not as often as someone likes', async () => {
    // Separate server so prior invalid-key tests have not consumed the 30s refetch budget.
    const fresh = await App.start();
    try {
      await fresh.register('owner');
      await fresh.activate();
      await fresh.member('rotating');
      fresh.central.rotateSigningKey();
      const before = fresh.central.jwksFetches;
      const again = fresh.client();
      assert.equal((await again.centralLogin('rotating')).location, '/');
      assert.ok(fresh.central.jwksFetches > before, 'refetched JWKS for new kid');
      // Many tokens signed by unknown keys cause no further fetch within 30 seconds.
      const start = fresh.central.jwksFetches;
      fresh.central.tamper = (_, header) => void (header.kid = crypto.randomUUID());
      for (let i = 0; i < 5; i++) await fresh.client().centralLogin('rotating');
      fresh.central.tamper = null;
      assert.equal(fresh.central.jwksFetches - start, 0, 'rate-limited after recent refetch');
    } finally {
      await fresh.stop();
    }
  });
});

test('SRV-2 an attempt ends only in the browser that started it, once, in time', async () => {
  const starter = app.client();
  const { url } = await starter.ok('POST', '/api/v1/central/login', {});
  const back = await starter.authorize(url, 'victim');
  const target = back.pathname + back.search;
  // Another browser, for example one that was sent the link.
  const other = app.client();
  assert.equal((await other.call('GET', target)).location, failedAt('other_browser'));
  // Its own attempt does not help either.
  await other.ok('POST', '/api/v1/central/login', {});
  assert.equal((await other.call('GET', target)).location, failedAt('other_browser'));
  const cookies = [...starter.cookies];
  assert.equal((await starter.call('GET', target)).location, '/#join');
  // Replayed with the old cookie.
  const replay = app.client({ cookies });
  assert.equal((await replay.call('GET', target)).location, failedAt('expired'));

  const late = app.client();
  const second = await late.ok('POST', '/api/v1/central/login', {});
  const answer = await late.authorize(second.url, 'victim');
  app.sql("UPDATE app.central_login_states SET expires_at=now()-interval '1 second'");
  assert.equal((await late.call('GET', answer.pathname + answer.search)).location, failedAt('expired'));
  assert.equal(app.sql("SELECT extract(epoch FROM max(expires_at)-max(created_at))::int FROM app.central_login_states").length > 0, true);
});

test('SRV-3 the same name or e-mail never links accounts', async () => {
  const client = app.client();
  assert.equal((await client.centralLogin('carol')).location, '/#join');
  const view = await client.ok('GET', '/api/v1/central/join');
  assert.equal(view.username_taken, true);
  assert.equal(app.sql("SELECT count(*) FROM app.central_accounts c JOIN app.user_profiles p USING(user_id) WHERE p.username='carol'"), '0');
});

async function desktopCode(who, challenge) {
  const browser = app.client();
  const start = await browser.call('GET', `/api/v1/central/app/start?port=5123&challenge=${challenge}&state=state-from-app`);
  assert.equal(start.status, 303);
  const back = await browser.follow(start.location, who);
  return { browser, location: back.location };
}

test('SRV-10 the desktop app gets a one-time code on 127.0.0.1 only', async () => {
  await app.member('desk');
  const { verifier, challenge } = pkce();
  const { browser, location } = await desktopCode('desk', challenge);
  const target = new URL(location);
  assert.equal(`${target.protocol}//${target.host}${target.pathname}`, 'http://127.0.0.1:5123/callback');
  assert.equal(target.searchParams.get('state'), 'state-from-app');
  assert.equal(session(browser), undefined, 'the system browser is not signed in');
  const code = target.searchParams.get('code');
  const exchange = (body) => app.client().call('POST', '/api/v1/auth/app/token', body);
  assert.equal((await exchange({ code, verifier: pkce().verifier })).status, 400);
  assert.equal((await exchange({ code, verifier })).status, 400, 'a wrong try uses the code up');

  // Many exchanges of one code at once: one session.
  const next = new URL((await desktopCode('desk', challenge)).location).searchParams.get('code');
  const results = await Promise.all(Array.from({ length: 8 }, () => exchange({ code: next, verifier })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400, 400, 400, 400, 400, 400, 400]);
  assert.equal(results.filter((r) => r.headers.getSetCookie().some((c) => c.startsWith('syna='))).length, 1);

  const old = new URL((await desktopCode('desk', challenge)).location).searchParams.get('code');
  assert.equal(app.sql("SELECT ceil(extract(epoch FROM max(expires_at)-now()))::int<=60 FROM app.central_app_codes"), 't');
  app.sql("UPDATE app.central_app_codes SET expires_at=now()-interval '1 second'");
  assert.equal((await exchange({ code: old, verifier })).status, 400);

  for (const bad of [`port=80&challenge=${challenge}&state=abcdefgh`, 'port=5123&challenge=short&state=abcdefgh',
    `port=5123&challenge=${challenge}&state=a%26b%3Dcdefgh`]) {
    assert.equal((await app.client().call('GET', `/api/v1/central/app/start?${bad}`)).status, 400, bad);
  }

  // 30 days from the last use.
  const app_ = app.client();
  const fresh = new URL((await desktopCode('desk', challenge)).location).searchParams.get('code');
  await app_.ok('POST', '/api/v1/auth/app/token', { code: fresh, verifier });
  const days = () => Number(app.sql("SELECT round(extract(epoch FROM max(expires_at)-now())/86400) FROM app.auth_sessions WHERE kind='app'"));
  app.sql("UPDATE app.auth_sessions SET expires_at=now()+interval '2 days' WHERE kind='app'");
  await app_.ok('GET', '/api/v1/me');
  assert.equal(days(), 30);
  app.sql("UPDATE app.auth_sessions SET expires_at=now()-interval '1 second' WHERE kind='app'");
  assert.equal((await app_.me()).status, 401);
});

test('SRV-10 a desktop sign-in that has to join first hands over afterwards', async () => {
  const { verifier, challenge } = pkce();
  const browser = app.client();
  const start = await browser.call('GET', `/api/v1/central/app/start?port=5123&challenge=${challenge}&state=abcdefgh`);
  const back = await browser.follow(start.location, 'deskjoiner');
  assert.equal(back.location, '/#join');
  const r = await browser.join();
  assert.equal(r.data.status, 'joined');
  const target = new URL(r.data.redirect);
  assert.equal(target.host, '127.0.0.1:5123');
  assert.equal(session(browser), undefined);
  await app.client().ok('POST', '/api/v1/auth/app/token', { code: target.searchParams.get('code'), verifier });
});

/** MIG-4 up to the question "link these two?". */
async function startLink(client, who, extra) {
  const { url } = await client.ok('POST', '/api/v1/central/link/start', { password: PASSWORD });
  assert.equal(new URL(url).searchParams.get('prompt'), 'login');
  return client.follow(url, who, extra);
}

test('MIG-4/5/6 linking takes four steps and changes nothing else', async () => {
  const user = old.erin;
  const server = (await user.ok('POST', '/api/v1/servers', { name: 'erin 팀' })).id;
  const agent = await user.ok('POST', `/api/v1/servers/${server}/agents`, { name: 'helper', slug: 'helper', scopes: ['chat:read'] });
  const tokens = await app.client({ program: true }).ok('POST', '/api/v1/agent-sessions/exchange', { enrollment_code: agent.enrollment_code });
  const sync = await user.ok('POST', '/api/v1/me/sync-credentials', { label: 'phone' });
  const snapshot = () => app.sql(`SELECT
      (SELECT string_agg(to_jsonb(t)::text, ',') FROM (SELECT * FROM app.user_profiles WHERE user_id='${user.id}') t),
      (SELECT string_agg(to_jsonb(t)::text, ',') FROM (SELECT * FROM app.user_storage_quotas WHERE user_id='${user.id}') t),
      (SELECT count(*) FROM app.team_server_roster WHERE user_id='${user.id}'),
      (SELECT count(*) FROM app.vaults WHERE owner_user_id='${user.id}'),
      (SELECT count(*) FROM app.agent_tokens WHERE owner_user_id='${user.id}' AND revoked_at IS NULL),
      (SELECT count(*) FROM app.sync_credentials WHERE user_id='${user.id}' AND revoked_at IS NULL)`);
  const before = snapshot();

  // Step 2: the old password again.
  assert.equal((await user.call('POST', '/api/v1/central/link/start', { password: 'wrong' })).status, 401);
  assert.equal((await user.call('POST', '/api/v1/central/link/start', {})).status, 401);
  assert.equal((await app.client().call('POST', '/api/v1/central/link/start', { password: PASSWORD })).status, 401);
  // Step 3: signed in to the central account just now.
  assert.equal((await startLink(user, 'erin_c', { auth_age: '3600' })).location, failedAt('stale_auth'));
  assert.equal((await user.ok('GET', '/api/v1/central/link')), null);
  assert.equal((await startLink(user, 'erin_c')).location, '/#link');
  const pending = await user.ok('GET', '/api/v1/central/link');
  assert.equal(pending.local, 'erin');
  assert.equal(pending.central, 'erin_c');
  assert.equal(app.sql("SELECT count(*) FROM app.central_accounts WHERE username='erin_c'"), '0', 'not yet');
  // Step 4.
  await user.ok('POST', '/api/v1/central/link', {});
  assert.equal(snapshot(), before, 'MIG-6');
  assert.equal((await user.me()).data.central.linked, true);
  const signedIn = app.client();
  assert.equal((await signedIn.centralLogin('erin_c')).location, '/');
  assert.equal((await signedIn.me()).data.id, user.id);
  const queue = app.client({ program: true });
  queue.bearer = tokens.access_token;
  assert.equal((await queue.call('GET', '/api/v1/agent/queue')).status, 200);
  assert.ok(sync.token);

  // MIG-5: one central account, one user; one user, one central account.
  const other = old.frank;
  assert.equal((await startLink(other, 'erin_c')).location, failedAt('linked_elsewhere'));
  assert.equal((await user.call('POST', '/api/v1/central/link/start', { password: PASSWORD })).status, 409);
});

test('MIG-4 an unanswered or cancelled link stays unlinked', async () => {
  const user = old.gina;
  await startLink(user, 'gina_c');
  // SEC-1: forged origin is refused on link cancellation.
  assert.equal((await user.call('DELETE', '/api/v1/central/link', undefined, { headers: { origin: 'https://evil.example.test' } })).status, 403);
  await user.ok('DELETE', '/api/v1/central/link');
  assert.equal((await user.call('POST', '/api/v1/central/link', {})).status, 400);
  // ENT-11: banning the central account between step 3 and step 4 refuses step 4.
  await startLink(user, 'gina_banned');
  const bannedSub = app.central.account('gina_banned').sub;
  app.sql(`INSERT INTO app.central_bans(sub,username) VALUES('${bannedSub}','gina_banned')`);
  assert.equal((await user.call('POST', '/api/v1/central/link', {})).status, 403);
  app.sql(`DELETE FROM app.central_bans WHERE sub='${bannedSub}'`);
  await user.ok('DELETE', '/api/v1/central/link');
  await startLink(user, 'gina_c');
  app.sql("UPDATE app.central_link_pending SET expires_at=now()-interval '1 second'");
  assert.equal((await user.call('POST', '/api/v1/central/link', {})).status, 400);
  assert.equal(app.sql("SELECT count(*) FROM app.central_accounts WHERE username='gina_c'"), '0');
  // Another session of the same user cannot confirm it.
  await startLink(user, 'gina_c');
  const second = (await app.localLogin('gina')).client;
  assert.equal((await second.call('POST', '/api/v1/central/link', {})).status, 400);
});

test('MIG-7 central only needs everyone linked, an administrator among them', async () => {
  const unlinked = await app.cli('mode', 'central');
  assert.notEqual(unlinked.code, 0);
  assert.match(unlinked.out, /boss|carol|frank|gina/);
  app.sql(`INSERT INTO app.central_accounts(user_id,sub,username,sgen,cgen)
      SELECT u.id, gen_random_uuid()::text, p.username, 1, 1 FROM app.users u JOIN app.user_profiles p ON p.user_id=u.id
       WHERE u.state<>'deleted' AND NOT p.operator AND NOT EXISTS(SELECT 1 FROM app.central_accounts c WHERE c.user_id=u.id)`);
  const noAdmin = await app.cli('mode', 'central');
  assert.notEqual(noAdmin.code, 0, noAdmin.out);
  app.central.account('boss_c');
  assert.equal((await startLink(boss, 'boss_c')).location, '/#link');
  await boss.ok('POST', '/api/v1/central/link', {});
  // MIG-7: an operator whose central account is disabled cannot satisfy the active-admin requirement.
  app.sql(`UPDATE app.central_accounts SET state='disabled' WHERE user_id='${boss.id}'`);
  assert.notEqual((await app.cli('mode', 'central')).code, 0, 'disabled central operator blocked');
  app.sql(`UPDATE app.central_accounts SET state='active' WHERE user_id='${boss.id}'`);
  await app.cliOk('mode', 'central');
  // Should an account ever be without a central one then, it stays out.
  const lone = (await app.client().call('POST', '/api/v1/central/login', {})).status;
  assert.equal(lone, 200);
  app.sql(`DELETE FROM app.central_accounts WHERE user_id='${old.carol.id}'`);
  assert.equal((await old.carol.me()).status, 403);
  const notLinkedStatus = await old.carol.ok('GET', '/api/v1/auth/status');
  assert.equal(notLinkedStatus.code, 'not_linked');
  assert.equal(notLinkedStatus.local_username, 'carol');
  // The old sign-in is closed and the screens say which way is left.
  assert.equal((await app.localLogin('erin')).status, 403);
  assert.equal((await app.client().ok('GET', '/api/v1/central/config')).mode, 'central');
  const signup = await app.client().call('POST', '/api/v1/signup', {
    invite: 'dev-only', username: 'zed', email: 'zed@example.test', password: PASSWORD, display_name: 'zed',
  });
  assert.equal(signup.status, 403);
  await app.cliOk('mode', 'transition');
});

test('MIG-8 the emergency link works once, for ten minutes, and is recorded', async () => {
  const link = async () => (await app.cliOk('emergency-link', 'boss')).match(/#emergency=([\w-]+)/)[1];
  const enter = (token) => app.client().call('POST', '/api/v1/central/emergency', { token });
  const token = await link();
  assert.ok(token.length >= 43);
  assert.ok(!app.sql('SELECT encode(token_hash,\'escape\') FROM app.central_emergency_links').includes(token));
  assert.equal(app.sql('SELECT round(extract(epoch FROM max(expires_at)-now())/60) FROM app.central_emergency_links'), '10');
  const results = await Promise.all(Array.from({ length: 6 }, () => enter(token)));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  const stale = await link();
  app.sql("UPDATE app.central_emergency_links SET expires_at=now()-interval '1 second'");
  assert.equal((await enter(stale)).status, 400);
  assert.equal((await enter('nonsense')).status, 400);
  for (const action of ['central.emergency_link.create', 'central.emergency_link.use']) {
    assert.ok(Number(app.sql(`SELECT count(*) FROM app.audit_logs WHERE action='${action}'`)) >= 1, action);
  }
  assert.ok(!app.log.includes(token));
  const missing = await app.cli('emergency-link', 'nobody_here');
  assert.notEqual(missing.code, 0);
});

test('MIG-8 relinking from the terminal', async () => {
  const user = await app.member('relink_me');
  const sync = await user.ok('POST', '/api/v1/me/sync-credentials', { label: 'phone' });
  const fresh = app.central.account('relink_new');
  const couch = () => app.client({ program: true }).call('GET', `/${sync.db_name}/`, undefined,
    { base: app.couch, headers: { authorization: `Bearer ${sync.token}` } });
  const { code, out } = await app.command(['relink', 'relink_me', fresh.sub], { input: '예\n' }).done;
  assert.equal(code, 0, out);
  assert.equal((await user.me()).status, 401, 'sessions of the old account end');
  assert.equal((await couch()).status, 200, 'sync stays without --disconnect');
  const signedIn = app.client();
  assert.equal((await signedIn.centralLogin('relink_new')).location, '/');
  assert.equal((await signedIn.me()).data.id, user.id);
  assert.equal((await couch()).status, 200, 'the first numbers seen are not a rise');
  const taken = await app.command(['relink', 'boss', fresh.sub], { input: '예\n' }).done;
  assert.notEqual(taken.code, 0, 'MIG-5');
  const again = app.central.account('relink_third');
  await app.command(['relink', 'relink_me', again.sub, '--disconnect'], { input: '예\n' }).done;
  assert.equal((await couch()).status, 401);
  assert.ok(Number(app.sql("SELECT count(*) FROM app.audit_logs WHERE action='central.relink'")) >= 2);
});

test('MIG-9/SRV-12 the export writes what the server holds, without secrets', async () => {
  const user = old.writer;
  const server = (await user.ok('POST', '/api/v1/servers', { name: '../../escape' })).id;
  const channel = (await user.ok('GET', `/api/v1/servers/${server}`)).channels[0].id;
  await user.ok('POST', `/api/v1/servers/${server}/channels/${channel}/messages`, { body: '내보낼 대화', client_id: crypto.randomUUID() });
  const dir = `${app.dir}/export`;
  await app.cliOk('export', dir);
  const files = fs.readdirSync(dir, { recursive: true }).map(String);
  assert.ok(files.some((f) => f.startsWith('teams/')), files.join());
  assert.ok(!files.some((f) => f.split('/').some((part) => part === '..' || part === '.')), 'names cannot climb out');
  assert.deepEqual(fs.readdirSync(app.dir).sort(), ['central', 'export'], 'nothing beside the folder');
  assert.ok(files.every((f) => !f.startsWith('escape')), files.join());
  const text = files.filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(`${dir}/${f}`, 'utf8')).join();
  assert.match(text, /내보낼 대화/);
  assert.ok(!text.includes('password') && !text.includes(app.central.server().secret));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const again = await app.cli('export', dir);
  assert.notEqual(again.code, 0, 'an existing folder is left alone');
});

async function reauth(client, who, extra) {
  const { url } = await client.ok('POST', '/api/v1/central/reauth', {});
  const q = new URL(url).searchParams;
  assert.equal(q.get('prompt'), 'login');
  assert.ok(!q.has('max_age') || Number(q.get('max_age')) >= 60);
  return client.follow(url, who, extra);
}
const remove = (client) => client.call('DELETE', '/api/v1/account', { password: '' });

test('SRV-9 deleting a central account needs a fresh central sign-in of the same person', async () => {
  const user = await app.member('leaving');
  assert.equal((await remove(user)).status, 403);
  assert.equal((await reauth(user, 'someone_else')).location, failedAt('wrong_account'));
  assert.equal((await remove(user)).status, 403);
  assert.equal((await reauth(user, 'leaving', { auth_age: '600' })).location, failedAt('stale_auth'));
  assert.equal((await remove(user)).status, 403);
  // A clock 50 seconds apart is allowed.
  assert.equal((await reauth(user, 'leaving', { auth_age: '50' })).location, '/#reauth-done');
  app.sql("UPDATE app.auth_sessions SET central_reauth_at=now()-interval '6 minutes'");
  assert.equal((await remove(user)).status, 403);
  await reauth(user, 'leaving');
  // Another session of the same person was not confirmed.
  const second = app.client();
  await second.centralLogin('leaving');
  assert.equal((await remove(second)).status, 403);
  assert.equal((await remove(user)).status, 200);
  assert.equal(app.sql("SELECT count(*) FROM app.central_accounts WHERE username='leaving'"), '0');
  // The account can join again as a new user.
  assert.equal((await app.client().centralLogin('leaving')).location, '/#join');
});

test('GEN-7 with the account service down, nobody is sent to a dead page', async () => {
  const start = () => app.client().call('POST', '/api/v1/central/login', {});
  assert.equal((await start()).status, 200);
  app.central.down = true;
  try {
    // The last answer is reused for a few seconds.
    await sleep(3500);
    const refused = await start();
    assert.equal(refused.status, 502);
    assert.match(refused.data.error, /연결하지 못했습니다/);
    const { challenge } = pkce();
    const desktop = await app.client().call('GET', `/api/v1/central/app/start?port=5123&challenge=${challenge}&state=abcdefgh`);
    assert.equal(desktop.location ?? '', failedAt('unreachable'));
  } finally {
    app.central.down = false;
  }
  await sleep(3500);
  assert.equal((await start()).status, 200);
});
