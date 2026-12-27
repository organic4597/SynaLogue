// Updating a server that runs the latest release, with its data in place
// (MIG-2, MIG-6): nothing changes until the operator registers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { App, PASSWORD, psql, totp } from './harness.mjs';

const VERSION = 'v0.15.0';
const RELEASE = `https://github.com/organic4597/SynaLogue/releases/download/${VERSION}`;

/** The unpacked release: from `SYNALOGUE_OLD_RELEASE_DIR`, or downloaded and
 *  checked against its published checksum. */
async function release(temp) {
  if (process.env.SYNALOGUE_OLD_RELEASE_DIR) return process.env.SYNALOGUE_OLD_RELEASE_DIR;
  const archive = `synalogue-${VERSION}-linux-x86_64.tar.gz`;
  const get = async (name) => {
    const response = await fetch(`${RELEASE}/${name}`);
    assert.equal(response.status, 200, `download ${name}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const [data, sums] = [await get(archive), (await get('SHA256SUMS')).toString()];
  const expected = sums.split('\n').find((line) => line.endsWith(archive))?.split(/\s+/)[0];
  assert.equal(crypto.createHash('sha256').update(data).digest('hex'), expected, 'checksum');
  fs.writeFileSync(path.join(temp, archive), data);
  execFileSync('tar', ['-xzf', archive], { cwd: temp });
  return path.join(temp, 'synalogue');
}

test(`MIG-2/6 updating from ${VERSION} keeps logins, data, agents and LiveSync`, { timeout: 180000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'synalogue-release-'));
  const old = await release(temp);
  const db = `upgrade_${process.pid}`;
  const migrate = (file) =>
    psql(db, `BEGIN; SET client_min_messages=warning; SET ROLE synalogue_owner;\n${fs.readFileSync(file, 'utf8')}\nCOMMIT;`);
  psql('postgres', `CREATE DATABASE ${db};`);
  psql(db, `GRANT CREATE ON DATABASE ${db} TO synalogue_owner;`);
  const oldMigrations = fs.readdirSync(`${old}/migrations`).filter((f) => f.endsWith('.sql')).sort();
  for (const file of oldMigrations) migrate(`${old}/migrations/${file}`);
  psql(db, `SET ROLE synalogue_owner; SELECT app.set_server_secret('${process.env.SERVER_SECRET}');`);
  psql(db, `WITH issuer AS (INSERT INTO app.users DEFAULT VALUES RETURNING id)
    INSERT INTO app.signup_invites(code_hash,max_uses,expires_at,created_by)
    SELECT sha256('dev-only'),1000,now()+interval '1 day',id FROM issuer;
    UPDATE app.users SET state='deleted', deleted_at=now();`);

  // The release, in use.
  const app = await App.start({ db, binary: `${old}/synalogue`, cwd: old });
  try {
    const user = await app.localUser('veteran');
    const op = await app.localUser('oldadmin');
    const opSecret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    psql(db, `UPDATE app.user_profiles SET operator=true WHERE user_id='${op.id}';`);
    app.env[`SYNALOGUE_TOTP_${op.id.replaceAll('-', '')}`] = opSecret;
    const server = (await user.ok('POST', '/api/v1/servers', { name: '오래된 팀' })).id;
    const channel = (await user.ok('GET', `/api/v1/servers/${server}`)).channels[0].id;
    await user.ok('POST', `/api/v1/servers/${server}/channels/${channel}/messages`, { body: '업데이트 전 대화', client_id: crypto.randomUUID() });
    const agent = await user.ok('POST', `/api/v1/servers/${server}/agents`, { name: 'helper', slug: 'helper', scopes: ['chat:read'] });
    const program = () => app.client({ program: true });
    const tokens = await program().ok('POST', '/api/v1/agent-sessions/exchange', { enrollment_code: agent.enrollment_code });
    const sync = await user.ok('POST', '/api/v1/me/sync-credentials', { label: 'phone' });
    const meBefore = (await user.me()).data;

    const everyRow = () => psql(db, `SELECT string_agg(format('%s:%s', t, n), ',' ORDER BY t) FROM (
        SELECT tablename AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM app.%I', tablename), false, true, '')))[1]::text AS n
          FROM pg_tables WHERE schemaname='app' AND tablename NOT IN ('auth_sessions','audit_logs','central_settings','central_accounts','central_login_states','central_tickets','central_link_pending','central_app_codes','central_emergency_links','entry_settings','entry_requests','rule_acceptances','central_bans','entry_attempts')) x;`);
    const rowsBefore = everyRow();

    // Update: new migrations, then the new program.
    await app.halt();
    const added = fs.readdirSync('migrations').filter((f) => f.endsWith('.sql') && !oldMigrations.includes(f)).sort();
    assert.ok(added.includes('0040_central_login.sql'), added.join());
    for (const file of added) migrate(`migrations/${file}`);
    Object.assign(app, { binary: process.env.BINARY, cwd: undefined });
    await app.boot();

    assert.equal(everyRow(), rowsBefore, 'no row added or removed');
    assert.equal(psql(db, 'SELECT login_mode FROM app.central_settings'), 'local');
    const me = await user.me();
    assert.equal(me.status, 200, 'the session from before still works');
    assert.deepEqual(me.data, meBefore, 'nothing new about central sign-in');
    assert.equal((await app.localLogin('veteran')).status, 200);
    assert.deepEqual((await app.client().ok('GET', '/api/v1/central/config')), { mode: 'local' });
    assert.equal((await app.client().call('POST', '/api/v1/central/login', {})).status, 404);
    await app.client().ok('POST', '/api/v1/signup', {
      invite: 'dev-only', username: 'newcomer', email: 'newcomer@example.test', password: PASSWORD, display_name: 'newcomer',
    });
    const history = await user.ok('GET', `/api/v1/servers/${server}/channels/${channel}/messages`);
    assert.match(JSON.stringify(history), /업데이트 전 대화/);
    const queue = program();
    queue.bearer = tokens.access_token;
    assert.equal((await queue.call('GET', '/api/v1/agent/queue')).status, 200);
    await program().ok('POST', '/api/v1/agent-sessions/refresh', { refresh_token: tokens.refresh_token });
    const couch = () => program().call('GET', `/${sync.db_name}/`, undefined,
      { base: app.couch, headers: { authorization: `Bearer ${sync.token}` } });
    assert.equal((await couch()).status, 200);

    // Operator TOTP step-up and invite management still work unchanged.
    await op.ok('POST', '/api/v1/stepup/verify', { code: totp(opSecret) });
    const createdInvite = await op.ok('POST', '/api/v1/operator/invites', { uses: 2 });
    assert.ok(createdInvite.code);
    const opState = await op.ok('GET', '/api/v1/operator');
    const invRow = opState.invites.find((i) => i.max_uses === 2);
    assert.ok(invRow, 'created invite listed');
    await op.ok('DELETE', `/api/v1/operator/invites/${invRow.id}`);

    // Code rollback check: v0.15.0 binary can still open the additive 0040 database.
    await app.halt();
    Object.assign(app, { binary: `${old}/synalogue`, cwd: old });
    await app.boot();
    assert.equal((await user.me()).status, 200, 'v0.15.0 reads session after 0040');
    assert.equal((await app.localLogin('veteran')).status, 200, 'v0.15.0 local login after 0040');
    assert.equal((await couch()).status, 200, 'v0.15.0 LiveSync after 0040');
    await app.halt();
    Object.assign(app, { binary: process.env.BINARY, cwd: undefined });
    await app.boot();

    // Then the operator registers: a transition, everything still works.
    await app.register('owner');
    await app.activate();
    assert.equal(psql(db, 'SELECT login_mode FROM app.central_settings'), 'transition');
    assert.equal((await user.me()).status, 200);
    assert.equal((await couch()).status, 200);
  } finally {
    await app.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
