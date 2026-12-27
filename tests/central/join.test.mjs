// Joining with a central account and the operator's conditions (ENT, SRV-13).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { App, psqlSession, until } from './harness.mjs';

let app;
let boss;

before(async () => {
  app = await App.start();
  await app.register('owner');
});
after(async () => app?.stop());

const OFF = {
  rules_enabled: false, rules_text: '', reconsent: false, password_enabled: false, password: '',
  questions_enabled: false, questions: [], approval_enabled: false, capacity_enabled: false,
  capacity_max: 100, new_user_quota_bytes: 2_000_000_000,
};
const conditions = (changes) => boss.ok('PUT', '/api/v1/operator/central/entry', { ...OFF, ...changes });
const overview = () => boss.ok('GET', '/api/v1/operator/central');
const members = () => Number(app.sql("SELECT count(*) FROM app.users WHERE state<>'deleted'"));
const listed = async (value) => {
  app.central.server().listed = value;
  await app.check();
};

/** A signed-in central account that has not joined yet. */
async function arrive(name, invite) {
  const client = app.client();
  const r = await client.centralLogin(name, { invite });
  assert.equal(r.location, '/#join', `${name}: ${r.location}`);
  return client;
}
const state = async (client) => (await client.ok('GET', '/api/v1/central/join')).state;
const joined = (r) => {
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'joined', JSON.stringify(r.data));
};
const invite = async (uses = 1) => (await boss.ok('POST', '/api/v1/operator/invites', { uses })).code;
/** Enough addresses that the per-address limit does not get in the way. */
const from = (ip) => ({ headers: { 'x-forwarded-for': ip } });

test('SRV-13 while the server waits for approval only its owner gets in', async () => {
  const stranger = app.client();
  const refused = await stranger.centralLogin('early');
  assert.match(refused.location, /^\/#central-error=/);
  // Even if the account service let them through, the server does not.
  app.central.letAnyoneIn = true;
  assert.equal((await app.client().centralLogin('early')).location, '/#central-error=server_pending');
  app.central.letAnyoneIn = false;

  boss = app.client();
  assert.equal((await boss.centralLogin('owner')).location, '/#join');
  joined(await boss.join());
  boss.id = (await boss.me()).data.id;
  // MIG-1: the registering account is the first administrator.
  assert.equal((await boss.me()).data.operator, true);
  await app.operator(boss);
  const made = await boss.call('POST', '/api/v1/operator/invites', { uses: 1 });
  assert.equal(made.status, 409, 'no invites before approval');
  const listing = await boss.call('PATCH', '/api/v1/operator/central/server', { listed: true, confirm_listing: true });
  assert.equal(listing.status, 409, 'no listing before approval');
  await app.activate({ listed: true });
});

test('ENT-1/2 all conditions are off by default and a listed server is open', async () => {
  const { entry } = await overview();
  for (const key of ['rules_enabled', 'password_enabled', 'questions_enabled', 'approval_enabled', 'capacity_enabled']) {
    assert.equal(entry[key], false, key);
  }
  const user = await arrive('open_one');
  assert.equal(await state(user), 'open');
  joined(await user.join());
  assert.equal((await user.me()).status, 200);
  assert.equal(app.sql("SELECT quota_bytes FROM app.user_storage_quotas q JOIN app.user_profiles p USING(user_id) WHERE p.username='open_one'"), '2000000000');
});

test('ENT-2 a private server is entered by invitation only', async () => {
  await listed(false);
  const user = await arrive('private_one');
  assert.equal(await state(user), 'invite_required');
  assert.equal((await user.join()).status, 403);
  assert.equal((await user.join({ invite: 'no-such-code' })).status, 403);
  const code = await invite();
  const membersBefore = members();
  const seen = await user.ok('POST', '/api/v1/central/join/invite', { invite: code });
  assert.equal(seen.state, 'open');
  assert.equal(seen.invited, true);
  assert.equal(members(), membersBefore, 'looking does not join');
  joined(await user.join());
  // An invite given at the start of the sign-in counts too.
  const early = await arrive('private_two', await invite());
  assert.equal(await state(early), 'open');
  joined(await early.join());
  await listed(true);
});

test('ENT-3/6/7 every condition that is on is checked by the server', async () => {
  await conditions({
    rules_enabled: true, rules_text: '서로 존중합니다.', password_enabled: true, password: 'open sesame',
    questions_enabled: true, questions: ['누구신가요?', '어떻게 알게 되었나요?'],
  });
  const user = await arrive('careful');
  const view = await user.ok('GET', '/api/v1/central/join');
  assert.equal(view.password, true);
  assert.equal(view.questions.length, 2);
  const rules_version = view.rules.version;
  const full = { rules_version, password: 'open sesame', answers: ['저는', '친구가'] };
  for (const [missing, body] of [
    ['rules', { ...full, rules_version: undefined }],
    ['an old version of the rules', { ...full, rules_version: rules_version - 1 }],
    ['the password', { ...full, password: undefined }],
    ['the right password', { ...full, password: 'wrong' }],
    ['the answers', { ...full, answers: [] }],
    ['one answer', { ...full, answers: ['저는'] }],
    ['an empty answer', { ...full, answers: ['저는', '  '] }],
    ['a short enough answer', { ...full, answers: ['저는', 'x'.repeat(501)] }],
  ]) {
    const r = await user.join(body);
    assert.ok([400, 403].includes(r.status), `without ${missing}: ${r.status}`);
  }
  assert.equal(app.sql("SELECT count(*) FROM app.user_profiles WHERE username='careful'"), '0');
  joined(await user.join(full));
  // Questions without approval: stored, and in at once.
  assert.match(app.sql("SELECT answers::text FROM app.entry_requests WHERE username='careful'"), /친구가/);

  // ENT-7: the invited skip the password and the questions, not the rules.
  const guest = await arrive('guest', await invite());
  const short = await guest.ok('GET', '/api/v1/central/join');
  assert.equal(short.password, false);
  assert.deepEqual(short.questions, []);
  assert.ok(short.rules);
  assert.equal((await guest.join()).status, 400);
  joined(await guest.join({ rules_version }));

  const six = await boss.call('PUT', '/api/v1/operator/central/entry',
    { ...OFF, questions_enabled: true, questions: ['1', '2', '3', '4', '5', '6'] });
  assert.equal(six.status, 400, 'ENT-6 at most five');
  await conditions({});
});

test('ENT-5 wrong entry passwords are limited per account and per address', async () => {
  await conditions({ password_enabled: true, password: 'open sesame' });
  assert.match(app.sql('SELECT password_hash FROM app.entry_settings'), /^\$argon2id\$/);
  app.sql('DELETE FROM app.entry_attempts');
  const user = await arrive('guesser');
  for (let i = 0; i < 5; i++) {
    const r = await user.call('POST', '/api/v1/central/join', { password: 'nope' }, from(`198.51.100.${i}`));
    assert.equal(r.status, 403, `try ${i}`);
  }
  const sixth = await user.call('POST', '/api/v1/central/join', { password: 'open sesame' }, from('198.51.100.9'));
  assert.equal(sixth.status, 429, 'the account is blocked even with the right one');

  // Twenty from one address, whatever the account.
  app.sql('DELETE FROM app.entry_attempts');
  const statuses = [];
  for (let n = 0; n < 5; n++) {
    const other = await arrive(`guesser_${n}`);
    for (let i = 0; i < 5; i++) {
      statuses.push((await other.call('POST', '/api/v1/central/join', { password: 'nope' }, from('192.0.2.1'))).status);
    }
  }
  assert.equal(statuses.filter((s) => s === 403).length, 20);
  assert.equal(statuses.filter((s) => s === 429).length, 5);

  // Parallel tries are counted one by one.
  app.sql('DELETE FROM app.entry_attempts');
  const racer = await arrive('racer');
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    racer.call('POST', '/api/v1/central/join', { password: 'nope' }, from(`203.0.113.${i}`))));
  assert.ok(results.filter((r) => r.status === 403).length <= 5, results.map((r) => r.status).join());
  app.sql('DELETE FROM app.entry_attempts');
  await conditions({});
});

test('ENT-4 the last seat goes to one of those arriving together', { timeout: 60000 }, async () => {
  const before = members();
  await conditions({ capacity_enabled: true, capacity_max: before + 1 });
  const clients = [];
  for (let i = 0; i < 8; i++) clients.push(await arrive(`seat_${i}`));
  const results = await Promise.all(clients.map((c) => c.join()));
  assert.equal(results.filter((r) => r.data.status === 'joined').length, 1, results.map((r) => r.status).join());
  assert.equal(results.filter((r) => r.status === 409).length, 7);
  assert.equal(members(), before + 1);
  // ENT-7: an invite does not make room.
  const late = await arrive('late', await invite());
  assert.equal(await state(late), 'full');
  assert.equal((await late.join()).status, 409);
  await conditions({});
});

test('ENT-8 an invite used by many at once never exceeds its uses', { timeout: 60000 }, async () => {
  await listed(false);
  const code = await invite(2);
  const clients = [];
  for (let i = 0; i < 6; i++) clients.push(await arrive(`share_${i}`, code));
  const results = await Promise.all(clients.map((c) => c.join()));
  assert.equal(results.filter((r) => r.data.status === 'joined').length, 2, JSON.stringify(results.map((r) => r.data)));
  assert.equal(app.sql("SELECT count(*) FROM app.users u JOIN app.user_profiles p ON p.user_id=u.id WHERE p.username LIKE 'share\\_%'"), '2');
  // Revoked and expired invites do not count.
  const revoked = await invite();
  const list = (await boss.ok('GET', '/api/v1/operator')).invites;
  for (const i of list) await boss.ok('DELETE', `/api/v1/operator/invites/${i.id}`);
  assert.equal(await state(await arrive('revoked_one', revoked)), 'invite_required');
  // Exhausted invite also does not unlock the join screen.
  const oneUse = await invite(1);
  joined(await (await arrive('used_once', oneUse)).join());
  assert.equal(await state(await arrive('used_twice', oneUse)), 'invite_required');
  const old = await invite();
  app.sql("UPDATE app.signup_invites SET expires_at=now()-interval '1 second'");
  assert.equal(await state(await arrive('expired_one', old)), 'invite_required');
  await listed(true);
});

test('ENT-8 an invite withdrawn while someone is joining lets nobody in', { timeout: 60000 }, async () => {
  await listed(false);
  const changes = { revoked: 'revoked_at=now()', expired: "expires_at=now()-interval '1 second'" };
  for (const [what, change] of Object.entries(changes)) {
    const user = await arrive(`racing_${what}`, await invite());
    assert.equal(await state(user), 'open');
    const id = app.sql('SELECT id FROM app.signup_invites ORDER BY id DESC LIMIT 1');
    // The invite is held, and withdrawn only once the join is waiting for it.
    const holder = psqlSession(app.db);
    await holder.run(`BEGIN; SELECT id FROM app.signup_invites WHERE id='${id}' FOR UPDATE;`);
    const joining = user.join();
    await until(() => app.sql(`SELECT count(*) FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%claim_invite%'
        AND pid<>pg_backend_pid()`) === '1', 'the join to reach the invite');
    await holder.run(`UPDATE app.signup_invites SET ${change} WHERE id='${id}'; COMMIT;`);
    await holder.end();
    assert.equal((await joining).status, 400, what);
    assert.equal(app.sql(`SELECT count(*) FROM app.user_profiles WHERE username='racing_${what}'`), '0');
  }
  await listed(true);
});

test('ENT-3/10 approval: one waiting application, seven days after a refusal', async () => {
  await conditions({ approval_enabled: true, questions_enabled: true, questions: ['왜?'] });
  const user = await arrive('applicant');
  assert.equal((await user.join({ answers: ['배우려고'] })).data.status, 'pending');
  assert.equal((await user.join({ answers: ['또'] })).data.status, 'pending');
  assert.equal(app.sql("SELECT count(*) FROM app.entry_requests WHERE username='applicant'"), '1');
  assert.equal((await user.me()).status, 401, 'no session while waiting');
  let { requests } = await overview();
  assert.equal(requests[0].answers[0].answer, '배우려고');
  await boss.ok('POST', `/api/v1/operator/central/requests/${requests[0].id}`, { approve: false });
  const again = await boss.call('POST', `/api/v1/operator/central/requests/${requests[0].id}`, { approve: true });
  assert.equal(again.status, 409, 'decided once');
  const refused = await arrive('applicant');
  const view = await refused.ok('GET', '/api/v1/central/join');
  assert.equal(view.state, 'rejected');
  assert.ok(view.retry_at > Date.now() / 1000 + 6 * 86400);
  assert.equal((await refused.join({ answers: ['다시'] })).status, 403);
  app.sql("UPDATE app.entry_requests SET decided_at=now()-interval '7 days 1 minute' WHERE username='applicant'");
  assert.equal((await refused.join({ answers: ['다시'] })).data.status, 'pending');
  ({ requests } = await overview());
  await boss.ok('POST', `/api/v1/operator/central/requests/${requests[0].id}`, { approve: true });
  const approved = await arrive('applicant');
  assert.equal(await state(approved), 'approved');
  joined(await approved.join({}));
  // The answers go 30 days after the decision.
  app.sql("UPDATE app.entry_requests SET decided_at=now()-interval '31 days' WHERE username='applicant'");
  await app.halt();
  await app.boot();
  await until(() => app.sql("SELECT count(*) FROM app.entry_requests WHERE username='applicant' AND answers<>'[]'") === '0', 'the cleanup');
  await conditions({});
});

test('ENT-9 changed rules: members stay, and agree again when asked', async () => {
  await conditions({ rules_enabled: true, rules_text: '첫 규칙' });
  const member = await arrive('ruled');
  const { rules } = await member.ok('GET', '/api/v1/central/join');
  joined(await member.join({ rules_version: rules.version }));
  await conditions({ rules_enabled: true, rules_text: '바뀐 규칙' });
  assert.equal((await member.me()).status, 200, 'not asked unless the operator chooses to');
  await conditions({ rules_enabled: true, rules_text: '다시 바뀐 규칙', reconsent: true });
  assert.equal((await member.me()).status, 403);
  assert.equal((await member.ok('GET', '/api/v1/auth/status')).code, 'rules');
  assert.equal((await boss.me()).status, 200, 'the one who wrote them is not asked');
  const current = await member.ok('GET', '/api/v1/central/rules');
  assert.equal(current.text, '다시 바뀐 규칙');
  assert.equal((await member.call('POST', '/api/v1/central/rules', { version: current.version - 1 })).status, 409);
  // SEC-1: forged origin is refused on rule acceptance.
  assert.equal((await member.call('POST', '/api/v1/central/rules', { version: current.version }, { headers: { origin: 'https://evil.example.test' } })).status, 403);
  await member.ok('POST', '/api/v1/central/rules', { version: current.version });
  assert.equal((await member.me()).status, 200);
  // ENT-9: turning rules off and later back on without reconsent must not block members who joined while rules were off.
  await conditions({});
  const joinedWhileOff = await app.member('joined_while_rules_off');
  await conditions({ rules_enabled: true, rules_text: '새로 켠 규칙', reconsent: false });
  assert.equal((await joinedWhileOff.me()).status, 200, 'no reconsent unless operator asks');
  await conditions({});
});

test('ENT-11 a banned account stays out, invited or not', async () => {
  const user = await app.member('troll');
  await boss.ok('POST', '/api/v1/operator/central/bans', { user_id: user.id });
  assert.equal((await user.me()).status, 401);
  assert.equal((await app.client().centralLogin('troll')).location, '/#central-error=banned');
  const code = await invite();
  assert.equal((await app.client().centralLogin('troll', { invite: code })).location, '/#central-error=banned');
  // Lifting the suspension alone does not lift the ban, on any way in.
  await boss.ok('PATCH', `/api/v1/operator/users/${user.id}`, { state: 'active' });
  assert.equal((await app.client().centralLogin('troll')).location, '/#central-error=banned');
  const link = (await app.cliOk('emergency-link', 'troll')).match(/#emergency=([\w-]+)/)[1];
  assert.equal((await app.client().call('POST', '/api/v1/central/emergency', { token: link })).status, 403);
  const sub = app.central.account('troll').sub;
  await boss.ok('DELETE', `/api/v1/operator/central/bans/${sub}`);
  assert.equal((await app.client().centralLogin('troll')).location, '/');

  // An applicant can be banned before ever joining.
  await conditions({ approval_enabled: true });
  const applicant = await arrive('spammer');
  await applicant.join();
  const { requests } = await overview();
  await boss.ok('POST', '/api/v1/operator/central/bans', { request_id: requests[0].id });
  assert.equal((await applicant.join()).status, 403);
  await conditions({});
});

test('ENT-12 a taken user name is replaced by one the person chooses', async () => {
  await app.member('dana');
  app.central.accounts.set('dana2', {
    ...app.central.account('dana2'), sub: crypto.randomUUID(), username: 'dana',
  });
  const second = await arrive('dana2');
  const view = await second.ok('GET', '/api/v1/central/join');
  assert.equal(view.username_taken, true);
  assert.equal((await second.join()).status, 409);
  assert.equal((await second.join({ username: 'Bad Name!' })).status, 400);
  joined(await second.join({ username: 'dana_b' }));
  assert.equal((await second.me()).data.username, 'dana_b');
  // SRV-3: it is a different person, not the first one.
  assert.equal(app.sql("SELECT count(*) FROM app.central_accounts WHERE username='dana'"), '2');
});

test('ENT-13 the first listing shows what newcomers get', async () => {
  app.sql('UPDATE app.central_settings SET listed_confirmed=false');
  await listed(false);
  await conditions({ approval_enabled: true });
  const first = await boss.ok('PATCH', '/api/v1/operator/central/server', { listed: true });
  assert.equal(first.need_confirm, true);
  assert.deepEqual(first.conditions, ['approval']);
  assert.equal(first.quota, 2_000_000_000);
  assert.equal(app.central.server().listed, false, 'nothing changed yet');
  await boss.ok('PATCH', '/api/v1/operator/central/server', { listed: true, confirm_listing: true });
  assert.equal(app.central.server().listed, true);
  assert.deepEqual(app.central.server().entry_conditions, ['approval']);
  await conditions({});
});

test('MIG-9/SEC-1 operator screens keep the second factor and refuse other origins', async () => {
  const user = await app.member('plain');
  assert.equal((await user.call('GET', '/api/v1/operator/central')).status, 403);
  // A new session of the operator has not passed the second factor yet.
  const cold = app.client();
  assert.equal((await cold.centralLogin('owner')).location, '/');
  assert.equal((await cold.call('GET', '/api/v1/operator/central')).status, 403);
  const forged = await boss.call('PUT', '/api/v1/operator/central/entry', OFF, { headers: { origin: 'https://evil.example.test' } });
  assert.equal(forged.status, 403);
  const headerless = await boss.call('POST', '/api/v1/central/login', {}, { headers: { 'x-synalogue': '' } });
  assert.equal(headerless.status, 403);
});


test('SRV-13 a central-only server waiting again lets only its owner in', async () => {
  const user = await app.member('waiting');
  const server = app.central.server();
  server.state = 'pending';
  await app.check();
  assert.equal((await user.me()).status, 403);
  assert.equal((await user.ok('GET', '/api/v1/auth/status')).code, 'server_pending');
  assert.equal((await boss.me()).status, 200);
  server.state = 'active';
  await app.check();
  assert.equal((await user.me()).status, 200);
});

test('SEC-8 the sign-in routes refuse a body over 64 KB', async () => {
  const send = (size) => app.client().call('POST', '/api/v1/central/login', { invite: 'x'.repeat(size) });
  assert.equal((await send(70 * 1024)).status, 413);
  assert.notEqual((await send(1024)).status, 413);
});
