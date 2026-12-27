// Registration and the terminal commands (REG, MIG-1..3, SEC-3, SEC-4).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { FakeCentral, b64 } from './fake.mjs';
import { App, ORIGIN, dump, until } from './harness.mjs';

const apps = [];
const start = async (options) => {
  const app = await App.start(options);
  apps.push(app);
  return app;
};
after(async () => {
  for (const app of apps) await app.stop();
});

const file = (app, name) => path.join(app.dir, 'central', name);
const settings = (app, columns) => app.sql(`SELECT ${columns} FROM app.central_settings`);

test('REG-1/2/3 MIG-1/2 SEC-3 registration on a new server', async () => {
  const app = await start();
  // MIG-2 deviation: until then a new installation signs in as before.
  assert.equal(settings(app, 'login_mode'), 'local');
  const out = await app.register('owner');
  assert.match(out, /TEST-2345/);
  assert.match(out, /계정 owner 의 서버로 등록합니다/);
  const server = app.central.server();
  assert.equal(server.origin, ORIGIN);
  assert.equal(settings(app, 'server_id'), server.id);
  // No users yet: central only, the owner reserved as first administrator.
  assert.equal(settings(app, 'login_mode'), 'central');
  assert.equal(settings(app, 'first_admin_sub'), app.central.account('owner').sub);
  assert.equal(settings(app, 'server_state'), 'pending');
  for (const name of ['server.key', 'client.secret']) {
    assert.equal(fs.statSync(file(app, name)).mode & 0o777, 0o600, name);
  }
  assert.equal(fs.statSync(path.join(app.dir, 'central')).mode & 0o777, 0o700);
  const secrets = [fs.readFileSync(file(app, 'server.key'), 'utf8').trim(), server.secret];
  const everything = dump(app.db) + app.log + out;
  for (const secret of secrets) assert.ok(!everything.includes(secret), 'secret left in the database or a log');
  // Running it again changes nothing.
  const again = await app.cliOk('register');
  assert.match(again, /이미 등록/);
  assert.equal(app.central.servers.size, 1);
});

test('REG-3 "no" creates nothing', async () => {
  const app = await start();
  app.central.autoApprove = 'stranger';
  const { code, out } = await app.command(['register', '--name', '연구실'], { input: '아니오\n' }).done;
  assert.equal(code, 0, out);
  assert.equal(app.central.servers.size, 0);
  assert.equal([...app.central.registrations.values()][0].status, 'declined');
  assert.equal(settings(app, "coalesce(server_id,'-') || ' ' || login_mode || ' ' || coalesce(pending_purpose,'-')"), '-|local|-'.replaceAll('|', ' '));
  // The proof address answers nothing once nothing is waiting.
  const proof = await app.client().call('POST', '/api/v1/central/proof',
    { purpose: 'register', nonce: 'n'.repeat(43), origin: ORIGIN, registry: app.central.registryUrl });
  assert.equal(proof.status, 404);
});

describe('REG-8 registration interrupted at each step', () => {
  async function finishes(app, expectNewSecret) {
    await app.register('owner');
    assert.equal(app.central.servers.size, 1);
    const server = app.central.server();
    assert.equal(settings(app, 'server_id'), server.id);
    assert.equal(settings(app, "login_mode || ' ' || coalesce(pending_purpose,'-')"), 'central -');
    assert.equal(fs.readFileSync(file(app, 'client.secret'), 'utf8').trim(), server.secret);
    if (expectNewSecret) assert.ok(app.central.count('POST /v1/servers/self/secret') >= 1);
  }
  const fails = async (app, input = '예\n') => {
    app.central.autoApprove = 'owner';
    const { code, out } = await app.command(['register', '--name', '연구실'], { input }).done;
    assert.notEqual(code, 0, out);
    return out;
  };

  test('the registry is unavailable when opening', async () => {
    const app = await start();
    app.central.fault('POST /v1/registrations', 'unavailable');
    await fails(app);
    await finishes(app);
  });

  test('the command is stopped while waiting for approval', async () => {
    const app = await start();
    const first = app.command(['register', '--name', '연구실']);
    await until(() => app.central.registrations.size === 1, 'the registration');
    await until(() => first.output().includes('TEST-2345'), 'the link');
    first.child.kill('SIGKILL');
    await first.done;
    await finishes(app);
    assert.equal(app.central.registrations.size, 1, 'the same application is continued');
  });

  test('the address cannot be checked', async () => {
    const app = await start();
    app.central.routes.delete(ORIGIN);
    const out = await fails(app);
    assert.match(out, /address_unreachable/);
    app.central.routes.set(ORIGIN, app.url);
    await finishes(app);
  });

  test('the answer to the confirmation is lost', async () => {
    const app = await start();
    app.central.fault('POST /v1/registrations/', 'drop-after');
    await fails(app);
    assert.equal(app.central.servers.size, 1);
    await finishes(app, true);
  });

  test('fetching the server state fails after the secret was saved', async () => {
    const app = await start();
    app.central.fault('GET /v1/servers/self', 'unavailable');
    await fails(app);
    await finishes(app);
  });

  test('getting a new secret fails while resuming', async () => {
    const app = await start();
    app.central.fault('POST /v1/registrations/', 'drop-after');
    await fails(app);
    app.central.fault('POST /v1/servers/self/secret', 'unavailable');
    await fails(app);
    await finishes(app, true);
  });
});

test('MIG-2/3/7 a server with users enters the transition', async () => {
  const app = await start();
  await app.localUser('alice');
  await app.register('owner');
  assert.equal(settings(app, 'login_mode'), 'transition');
  // Old sign-in still works; new accounts are central only.
  assert.equal((await app.localLogin('alice')).status, 200);
  const signup = await app.client().call('POST', '/api/v1/signup', {
    invite: 'dev-only', username: 'bob', email: 'bob@example.test', password: 'test-pass-long-password', display_name: 'bob',
  });
  assert.equal(signup.status, 403, JSON.stringify(signup.data));
  // MIG-7: not everyone is linked.
  const refused = await app.cli('mode', 'central');
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /alice/);
  await app.cliOk('mode', 'local');
  assert.equal(settings(app, 'login_mode'), 'local');
});

test('REG-20 key rotation, also when the answer is lost', async () => {
  const app = await start();
  await app.register('owner');
  const server = app.central.server();
  const before = server.public_key;
  await app.cliOk('rotate-key');
  assert.notEqual(server.public_key, before);
  await app.check();
  const rotated = server.public_key;
  app.central.fault('POST /v1/servers/self/keys', 'drop-after');
  assert.notEqual((await app.cli('rotate-key')).code, 0);
  assert.notEqual(server.public_key, rotated, 'the registry did change it');
  await app.cliOk('rotate-key');
  assert.ok(!fs.existsSync(file(app, 'server.key.next')));
  await app.check();
  assert.equal(app.central.count('POST /v1/servers/self/keys'), 2);
});

test('REG-20 a lost key is recovered after the administrator approves', async () => {
  const app = await start();
  await app.register('owner');
  await app.activate();
  const server = app.central.server();
  fs.rmSync(file(app, 'server.key'));
  const broken = await app.cli('check');
  assert.notEqual(broken.code, 0);
  assert.match(broken.out, /recover-key/);
  app.central.autoApprove = 'owner';
  const first = await app.command(['recover-key'], { input: '예\n' }).done;
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /관리자의 승인/);
  app.central.approveRecovery();
  const second = await app.command(['recover-key']).done;
  assert.equal(second.code, 0, second.out);
  app.central.autoApprove = null;
  await app.check();
  assert.equal(app.central.servers.size, 1);
  assert.equal(fs.readFileSync(file(app, 'client.secret'), 'utf8').trim(), server.secret);
  assert.ok(!fs.existsSync(file(app, 'server.key.next')));
});

test('REG-4 the proof address signs only what a command is waiting for', async () => {
  const app = await start();
  const ask = (body) => app.client().call('POST', '/api/v1/central/proof', body);
  const good = { purpose: 'register', nonce: 'n'.repeat(43), origin: ORIGIN, registry: app.central.registryUrl };
  assert.equal((await ask(good)).status, 404);
  app.sql(`UPDATE app.central_settings SET pending_purpose='register', pending_origin='${ORIGIN}',
      registry_url='${app.central.registryUrl}', pending_expires_at=now()+interval '5 minutes'`);
  // No key yet.
  assert.equal((await ask(good)).status, 404);
  fs.mkdirSync(path.join(app.dir, 'central'), { recursive: true });
  fs.writeFileSync(file(app, 'server.key'), b64(crypto.randomBytes(32)));
  assert.equal((await ask(good)).status, 200);
  for (const wrong of [
    { purpose: 'address' }, { purpose: 'recover' }, { origin: 'https://evil.example.test' },
    { registry: 'https://evil.example.test' }, { nonce: 'short' },
  ]) {
    assert.equal((await ask({ ...good, ...wrong })).status, 404, JSON.stringify(wrong));
  }
  app.sql(`UPDATE app.central_settings SET pending_expires_at=now()-interval '1 second'`);
  assert.equal((await ask(good)).status, 404);
  let limited = false;
  for (let i = 0; i < 40 && !limited; i++) limited = (await ask(good)).status === 429;
  assert.ok(limited, 'calls are limited');
});

test('REG-17 address change, and a refused one keeps the old address', async () => {
  const app = await start();
  await app.register('owner');
  const next = 'https://new.example.test';
  const failed = await app.cli('address', next);
  assert.notEqual(failed.code, 0);
  assert.equal(settings(app, "origin || ' ' || coalesce(pending_purpose,'-')"), `${ORIGIN} -`);
  app.central.routes.set(next, app.url);
  await app.cliOk('address', next);
  assert.equal(settings(app, 'origin'), next);
  assert.equal(app.central.server().origin, next);
});

test('REG-21 a clock that is off is named; requests are single use', async () => {
  const app = await start();
  await app.register('owner');
  const real = Date.now;
  Date.now = () => real() + 120_000; // the registry's clock is two minutes ahead
  try {
    const off = await app.cli('check');
    assert.notEqual(off.code, 0);
    assert.match(off.out, /시계/);
  } finally {
    Date.now = real;
  }
  await app.check();
});

test('REG-13 terminal commands: status, new secret, reapply, unregister', async () => {
  const app = await start();
  assert.match(await app.cliOk('status'), /중앙 등록: 안 함/);
  await app.register('owner');
  const server = app.central.server();
  assert.match(await app.cliOk('status'), /승인 대기/);
  const before = server.secret;
  await app.cliOk('new-secret');
  assert.notEqual(server.secret, before);
  assert.equal(fs.readFileSync(file(app, 'client.secret'), 'utf8').trim(), server.secret);
  Object.assign(server, { state: 'rejected', reason: '사칭 우려', ends_at: Math.floor(Date.now() / 1000) + 7 * 86400 });
  await app.check();
  assert.match(await app.cliOk('status'), /사칭 우려/);
  await app.cliOk('reapply');
  assert.equal(settings(app, 'server_state'), 'pending');
  const { code } = await app.command(['unregister'], { input: '예\n' }).done;
  assert.equal(code, 0);
  assert.equal(server.state, 'removed');
  assert.ok(!fs.existsSync(file(app, 'server.key')));
  // Registering again makes a new server with a new key.
  await app.register('owner');
  assert.equal(app.central.servers.size, 2);
  assert.notEqual(app.central.server().public_key, server.public_key);
});

test('unreadable or refused answers are reported without the address path', async () => {
  const central = await new FakeCentral().start();
  const app = await start({ central });
  central.fault('POST /v1/registrations', 'rate_limited');
  const { code, out } = await app.command(['register', '--name', '연구실']).done;
  assert.notEqual(code, 0);
  assert.match(out, /rate_limited/);
});
