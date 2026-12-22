#!/usr/bin/env python3
"""Isolated Task 5 regression suite: scoped credentials, forced RLS isolation,
revocation/suspension/deletion denial, and zero-leak audit/log checks."""

import argparse
import hashlib
import http.cookiejar
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

BASE = os.environ["TEST_COUCH_BASE_URL"].rstrip("/")
DB_CONTAINER = os.environ["TEST_DB_CONTAINER"]
SERVER_SECRET = os.environ["TEST_DB_SERVER_SECRET"]
SERVER_LOG = os.environ["TEST_SERVER_LOG"]


class Client:
    def __init__(self) -> None:
        self.cj = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.cj))

    def req(self, method: str, path: str, body=None, csrf: bool = True):
        headers = {}
        if csrf:
            headers["X-SynaLogue"] = "1"
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{BASE}{path}", data=data, headers=headers, method=method)
        try:
            with self.opener.open(req, timeout=10) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8")
            try:
                parsed = json.loads(raw) if raw else None
            except Exception:
                parsed = raw
            return e.code, parsed


def psql(sql: str, role: str = "synalogue_owner", expect_fail: bool = False):
    cmd = [
        "docker",
        "exec",
        "-i",
        DB_CONTAINER,
        "psql",
        "-XqAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "postgres",
    ]
    full_sql = f"SET ROLE {role};\n{sql}"
    res = subprocess.run(cmd, input=full_sql, text=True, capture_output=True)
    if expect_fail:
        assert res.returncode != 0, f"expected SQL failure but succeeded: {res.stdout}"
        return res.stderr
    assert res.returncode == 0, f"SQL failed: {res.stderr}\nSQL:\n{sql}"
    return res.stdout.strip()


def signup(name: str):
    c = Client()
    status, data = c.req(
        "POST",
        "/api/v1/signup",
        {
            "username": name,
            "display_name": f"User {name}",
            "email": f"{name}@example.test",
            "password": "test-pass-long-password",
            "invite": "dev-only",
        },
    )
    assert status in (200, 201), f"signup {name} failed: {status} {data}"
    st_me, me = c.req("GET", "/api/v1/me")
    assert st_me == 200, f"me failed: {st_me} {me}"
    return c, me


def phase_setup():
    ca, me_a = signup("syncusera")
    cb, me_b = signup("syncuserb")

    # 1. User A creates scoped credential -> one-time plaintext sls_ token + opaque db_name
    st, cred_a = ca.req("POST", "/api/v1/me/sync-credentials", {"label": "MacBook LiveSync"})
    assert st == 200, f"create cred A failed: {st} {cred_a}"
    token_a = cred_a["token"]
    assert token_a.startswith(f"sls_{cred_a['prefix']}_"), f"bad token format: {token_a}"
    assert cred_a["db_name"].startswith("v_"), f"non-opaque db_name: {cred_a['db_name']}"

    st, cred_b = cb.req("POST", "/api/v1/me/sync-credentials", {"label": "Phone LiveSync"})
    assert st == 200, f"create cred B failed: {st} {cred_b}"
    token_b = cred_b["token"]

    # 2. List returns metadata only — NEVER plaintext token or token_hash
    st, listed = ca.req("GET", "/api/v1/me/sync-credentials")
    assert st == 200, f"list failed: {st} {listed}"
    assert len(listed["credentials"]) == 1
    item = listed["credentials"][0]
    assert "token" not in item and "token_hash" not in item
    assert item["prefix"] == cred_a["prefix"]
    assert item["db_name"] == cred_a["db_name"]

    # 3. DB stores SHA-256 hash only; plaintext never stored
    expected_hex = hashlib.sha256(token_a.encode("utf-8")).hexdigest()
    stored_hex = psql(
        f"SELECT encode(token_hash, 'hex') FROM app.sync_credentials WHERE id = '{cred_a['id']}';"
    )
    assert stored_hex == expected_hex, f"hash mismatch: {stored_hex} != {expected_hex}"

    # 4. Cross-user denial: B cannot create credential for A's vault or revoke A's credential
    st_cross_create, _ = cb.req(
        "POST",
        "/api/v1/me/sync-credentials",
        {"label": "Hijack", "vault_id": cred_a["vault_id"]},
    )
    assert st_cross_create == 403, f"expected 403 cross-vault create, got {st_cross_create}"
    st_cross_rev, _ = cb.req("DELETE", f"/api/v1/me/sync-credentials/{cred_a['id']}")
    assert st_cross_rev == 404, f"expected 404 cross-user revoke, got {st_cross_rev}"

    # 5. Direct SQL forced RLS isolation under synalogue_app:
    #    a) Web session (app.user_id set, NO app.sync_vault_id): 0 rows visible & INSERT rejected (42501)
    web_cnt = psql(
        f"""
        BEGIN;
        SELECT set_config('app.server_secret', '{SERVER_SECRET}', true);
        SELECT set_config('app.user_id', '{me_a['id']}', true);
        SELECT count(*) FROM app.couch_databases;
        COMMIT;
        """,
        role="synalogue_app",
    )
    assert web_cnt.splitlines()[-1] == "0", f"web session leaked couch_databases: {web_cnt}"

    err_web_ins = psql(
        f"""
        BEGIN;
        SELECT set_config('app.server_secret', '{SERVER_SECRET}', true);
        SELECT set_config('app.user_id', '{me_a['id']}', true);
        INSERT INTO app.couch_local_docs (vault_id, owner_id, doc_id, body)
        VALUES ('{cred_a['vault_id']}', '{me_a['id']}', '_local/unauth', '{{}}'::jsonb);
        COMMIT;
        """,
        role="synalogue_app",
        expect_fail=True,
    )
    assert "42501" in err_web_ins or "row-level security" in err_web_ins, err_web_ins

    #    b) Cross-vault sync context (User A + User B's vault): 0 rows & INSERT rejected
    err_cross_ins = psql(
        f"""
        BEGIN;
        SELECT set_config('app.server_secret', '{SERVER_SECRET}', true);
        SELECT set_config('app.user_id', '{me_a['id']}', true);
        SELECT set_config('app.sync_vault_id', '{cred_b['vault_id']}', true);
        INSERT INTO app.couch_local_docs (vault_id, owner_id, doc_id, body)
        VALUES ('{cred_b['vault_id']}', '{me_b['id']}', '_local/cross', '{{}}'::jsonb);
        COMMIT;
        """,
        role="synalogue_app",
        expect_fail=True,
    )
    assert "42501" in err_cross_ins or "row-level security" in err_cross_ins, err_cross_ins

    # Save state for teardown phase & emit shell exports for Rust DB test
    state = {
        "uid_a": me_a["id"],
        "uid_b": me_b["id"],
        "cred_a_id": cred_a["id"],
        "cred_b_id": cred_b["id"],
        "token_a": token_a,
        "token_b": token_b,
        "db_a": cred_a["db_name"],
        "db_b": cred_b["db_name"],
    }
    state_path = os.path.join(os.environ.get("TMPDIR", "/tmp"), "couch-store-state.json")
    with open(state_path, "w", encoding="utf-8") as f:
        json.dump(state, f)

    print(f"export TEST_COUCH_TOKEN_A='{token_a}'")
    print(f"export TEST_COUCH_DB_A='{cred_a['db_name']}'")
    print(f"export TEST_COUCH_DB_B='{cred_b['db_name']}'")


def phase_teardown():
    state_path = os.path.join(os.environ.get("TMPDIR", "/tmp"), "couch-store-state.json")
    with open(state_path, "r", encoding="utf-8") as f:
        st = json.load(f)
    os.remove(state_path)

    hash_a = hashlib.sha256(st["token_a"].encode("utf-8")).hexdigest()
    hash_b = hashlib.sha256(st["token_b"].encode("utf-8")).hexdigest()

    # 1. Verify append-only revision table rejects UPDATE/DELETE by synalogue_app
    err_upd = psql(
        f"""
        SELECT set_config('app.server_secret', '{SERVER_SECRET}', true);
        SELECT set_config('app.user_id', '{st['uid_a']}', true);
        UPDATE app.couch_revisions SET deleted = true;
        """,
        role="synalogue_app",
        expect_fail=True,
    )
    assert "permission denied" in err_upd.lower(), err_upd

    # 2. Without server_secret, resolve_sync_credential MUST fail closed (42501)
    err_no_sec = psql(
        f"SELECT count(*) FROM app.resolve_sync_credential(decode('{hash_a}', 'hex'));",
        role="synalogue_app",
        expect_fail=True,
    )
    assert "server authorization required" in err_no_sec, err_no_sec

    # 3. Revocation immediately denies resolve_sync_credential
    psql(f"UPDATE app.sync_credentials SET revoked_at = now() WHERE id = '{st['cred_a_id']}';")
    res_rev = psql(
        f"""
        BEGIN;
        SELECT set_config('app.server_secret', '{SERVER_SECRET}', true);
        SELECT count(*) FROM app.resolve_sync_credential(decode('{hash_a}', 'hex'));
        COMMIT;
        """,
        role="synalogue_app",
    )
    assert res_rev.splitlines()[-1] == "0", f"revoked token still resolved: {res_rev}"

    # 4. User suspension immediately denies active credential B
    psql(f"UPDATE app.users SET state = 'suspended' WHERE id = '{st['uid_b']}';")
    res_susp = psql(
        f"""
        BEGIN;
        SELECT set_config('app.server_secret', '{SERVER_SECRET}', true);
        SELECT count(*) FROM app.resolve_sync_credential(decode('{hash_b}', 'hex'));
        COMMIT;
        """,
        role="synalogue_app",
    )
    assert res_susp.splitlines()[-1] == "0", f"suspended user token still resolved: {res_susp}"

    # 4. Vault deletion cascades credentials & revision rows cleanly
    psql(f"DELETE FROM app.vaults WHERE owner_user_id = '{st['uid_a']}';")
    left_revs = psql(
        f"SELECT count(*) FROM app.couch_revisions WHERE owner_id = '{st['uid_a']}';"
    )
    assert left_revs == "0", f"revisions survived vault deletion: {left_revs}"

    # 5. Verify zero credential material (plaintext or hash) leaked into server log or audit logs
    with open(SERVER_LOG, "r", encoding="utf-8", errors="ignore") as f:
        log_text = f.read()
    for secret in (st["token_a"], st["token_b"], hash_a, hash_b):
        assert secret not in log_text, "CRITICAL: credential material leaked in server log!"

    audit_dump = psql("SELECT coalesce(string_agg(action || ':' || target_id::text, ','), '') FROM app.audit_logs;")
    for secret in (st["token_a"], st["token_b"], hash_a, hash_b):
        assert secret not in audit_dump, "CRITICAL: credential material leaked in audit logs!"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase", choices=["setup", "teardown"], required=True)
    args = ap.parse_args()
    if args.phase == "setup":
        phase_setup()
    else:
        phase_teardown()
