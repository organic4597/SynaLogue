//! Joining this server with a central account (ENT-1..13) and the operator's
//! settings for it. Every condition is checked here, in the transaction that
//! creates the user; the screens only show what this says.

use std::net::{IpAddr, SocketAddr};

use argon2::{Argon2, PasswordHasher, password_hash::SaltString, password_hash::rand_core::OsRng};
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::files::Files;
use super::login::{
    self, TICKET_COOKIE, app_callback, claim_first_admin, client_label, cookie, new_app_code,
    read_cookie, same_origin, with_cookie,
};
use super::{Settings, server, settings};
use crate::modules::identity::{access::operator, session};
use crate::platform::{
    App, Error, Tx, access, bad, conflict, digest, forbidden, missing, session_cookie, too_many,
};

/// ENT-5: wrong entry passwords allowed in 15 minutes.
const PER_ACCOUNT: i64 = 5;
const PER_ADDRESS: i64 = 20;
const QUESTION_CHARS: usize = 200;
/// ENT-6.
const MAX_QUESTIONS: usize = 5;
const ANSWER_CHARS: usize = 500;

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/central/join", get(view).post(join))
        .route("/central/join/invite", post(use_invite))
        .route("/operator/central", get(overview))
        .route("/operator/central/entry", put(save_entry))
        .route("/operator/central/server", patch(save_server))
        .route("/operator/central/check", post(check_now))
        .route("/operator/central/requests/{id}", post(decide))
        .route("/operator/central/bans", post(ban))
        .route("/operator/central/bans/{sub}", delete(unban))
}

#[derive(sqlx::FromRow)]
struct Entry {
    rules_enabled: bool,
    rules_text: String,
    rules_version: i32,
    password_enabled: bool,
    password_hash: Option<String>,
    questions_enabled: bool,
    questions: Vec<String>,
    approval_enabled: bool,
    capacity_enabled: bool,
    capacity_max: i32,
    new_user_quota_bytes: i64,
}

impl Entry {
    fn conditions(&self) -> Vec<&'static str> {
        [
            ("rules", self.rules_enabled),
            ("password", self.password_enabled),
            (
                "questions",
                self.questions_enabled && !self.questions.is_empty(),
            ),
            ("approval", self.approval_enabled),
            ("capacity", self.capacity_enabled),
        ]
        .into_iter()
        .filter_map(|(name, on)| on.then_some(name))
        .collect()
    }
}

const ENTRY: &str = "SELECT rules_enabled,rules_text,rules_version,password_enabled,password_hash,
    questions_enabled,questions,approval_enabled,capacity_enabled,capacity_max,new_user_quota_bytes
    FROM app.entry_settings";

/// The kinds of conditions that are on, as the registry lists them.
pub(super) async fn enabled_conditions(
    pool: &sqlx::PgPool,
) -> Result<Vec<&'static str>, sqlx::Error> {
    Ok(sqlx::query_as::<_, Entry>(ENTRY)
        .fetch_one(pool)
        .await?
        .conditions())
}

#[derive(sqlx::FromRow)]
struct Ticket {
    sub: String,
    username: String,
    display_name: String,
    sgen: i64,
    cgen: i64,
    invite_hash: Option<Vec<u8>>,
    app_port: Option<i32>,
    app_challenge: Option<String>,
    app_state: Option<String>,
}

async fn ticket(a: &App, h: &HeaderMap) -> Result<(Vec<u8>, Ticket), Error> {
    let expired = || {
        Error(
            StatusCode::UNAUTHORIZED,
            "로그인한 지 오래되었습니다. SynaLogue 계정으로 다시 로그인해 주세요.",
        )
    };
    let hash = digest(read_cookie(h, TICKET_COOKIE).ok_or_else(expired)?);
    let ticket = sqlx::query_as(
        "SELECT sub,username,display_name,sgen,cgen,invite_hash,app_port,app_challenge,app_state
           FROM app.central_tickets WHERE token_hash=$1 AND expires_at>now()",
    )
    .bind(&hash)
    .fetch_optional(&a.pool)
    .await?
    .ok_or_else(expired)?;
    Ok((hash, ticket))
}

/// Where one signed-in central account stands before joining.
struct Gate {
    entry: Entry,
    owner: bool,
    invited: bool,
    /// The latest application: id, status, when decided (seconds).
    request: Option<(Uuid, String, Option<i64>)>,
    state: &'static str,
    retry_at: Option<i64>,
}

impl Gate {
    /// Password, questions and approval: not asked of the owner, the invited
    /// or someone already approved (ENT-7).
    fn screened(&self) -> bool {
        !self.owner && !self.invited && self.state != "approved"
    }
    fn needs_rules(&self) -> bool {
        !self.owner && self.entry.rules_enabled
    }
}

async fn gate(tx: &mut Tx, s: &Settings, sub: &str, invite: Option<&[u8]>) -> Result<Gate, Error> {
    let banned: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.central_bans WHERE sub=$1)")
            .bind(sub)
            .fetch_one(&mut **tx)
            .await?;
    // ENT-11: before invites and conditions.
    if banned {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "이 서버의 운영자가 이 계정의 입장을 막았습니다.",
        ));
    }
    let entry: Entry = sqlx::query_as(ENTRY).fetch_one(&mut **tx).await?;
    let owner = s.owner_sub.as_deref() == Some(sub);
    let invited = match invite {
        Some(hash) => {
            sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM app.signup_invites WHERE code_hash=$1
                AND revoked_at IS NULL AND expires_at>now() AND used_count<max_uses)",
            )
            .bind(hash)
            .fetch_one(&mut **tx)
            .await?
        }
        None => false,
    };
    let request: Option<(Uuid, String, Option<i64>)> = sqlx::query_as(
        "SELECT id,status,extract(epoch FROM decided_at)::bigint FROM app.entry_requests
          WHERE sub=$1 ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(sub)
    .fetch_optional(&mut **tx)
    .await?;
    let members: i64 = sqlx::query_scalar("SELECT count(*) FROM app.users WHERE state<>'deleted'")
        .fetch_one(&mut **tx)
        .await?;
    let now = super::registry::now();
    // ENT-10: seven days after a refusal.
    let retry_at = match &request {
        Some((_, status, Some(at))) if status == "rejected" && at + 7 * 86400 > now => {
            Some(at + 7 * 86400)
        }
        _ => None,
    };
    let approved = request.as_ref().is_some_and(|r| r.1 == "approved");
    let pending = request.as_ref().is_some_and(|r| r.1 == "pending");
    let full = entry.capacity_enabled && members >= i64::from(entry.capacity_max);
    let state = if s.closed() {
        "closed"
    } else if s.server_state.as_deref() == Some("pending") && !owner {
        "server_pending"
    } else if owner {
        "open"
    } else if invited {
        if full { "full" } else { "open" }
    } else if pending {
        "pending"
    } else if retry_at.is_some() {
        "rejected"
    } else if approved {
        if full { "full" } else { "approved" }
    } else if !s.listed {
        // ENT-2: a private server is entered by invitation only.
        "invite_required"
    } else if full {
        "full"
    } else {
        "open"
    };
    Ok(Gate {
        entry,
        owner,
        invited,
        request,
        state,
        retry_at,
    })
}

fn blocked(state: &str) -> Error {
    match state {
        "closed" => access::denial("server_closed"),
        "server_pending" => access::denial("server_pending"),
        "invite_required" => Error(
            StatusCode::FORBIDDEN,
            "비공개 서버입니다. 운영자에게 초대 코드를 받아 입력해 주세요.",
        ),
        "full" => Error(
            StatusCode::CONFLICT,
            "이 서버의 정원이 찼습니다. 운영자에게 문의해 주세요.",
        ),
        "rejected" => Error(
            StatusCode::FORBIDDEN,
            "입장 신청이 거절되었습니다. 거절된 날부터 7일 뒤에 다시 신청할 수 있습니다.",
        ),
        _ => forbidden(),
    }
}

/// A username this server accepts, from the central one.
fn local_username(central: &str) -> String {
    let mut name: String = central
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .take(32)
        .collect();
    while name.len() < 3 {
        name.push('_');
    }
    name
}

fn valid_username(name: &str) -> bool {
    (3..=32).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

async fn username_taken(tx: &mut Tx, name: &str) -> Result<bool, Error> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.user_profiles WHERE username=$1)")
            .bind(name)
            .fetch_one(&mut **tx)
            .await?,
    )
}

/// What the joining screen shows.
async fn view(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (_, t) = ticket(&a, &h).await?;
    let s = settings(&a.pool).await?;
    let mut tx = a.pool.begin().await?;
    let g = gate(&mut tx, &s, &t.sub, t.invite_hash.as_deref()).await?;
    let username = local_username(&t.username);
    let taken = username_taken(&mut tx, &username).await?;
    let screened = g.screened();
    Ok(Json(json!({
        "server_name": s.name,
        "central_username": t.username,
        "central_id": t.sub,
        "state": g.state,
        "retry_at": g.retry_at,
        "invited": g.invited,
        "rules": g.needs_rules().then(|| json!({"version": g.entry.rules_version, "text": g.entry.rules_text})),
        "password": screened && g.entry.password_enabled,
        "questions": if screened && g.entry.questions_enabled { g.entry.questions.clone() } else { Vec::new() },
        "approval": screened && g.entry.approval_enabled,
        "username": username,
        "username_taken": taken,
        "transition": s.mode() == "transition",
    })))
}

#[derive(Deserialize)]
struct InviteInput {
    invite: String,
}

/// Remember an invite code for this ticket and show where that leaves it. It
/// joins nothing: the screen still has to show the rules and the name.
async fn use_invite(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<InviteInput>,
) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (hash, _) = ticket(&a, &h).await?;
    let code = x.invite.trim();
    if code.is_empty() || code.len() > 256 {
        return Err(bad("초대 코드를 입력해 주세요."));
    }
    sqlx::query("UPDATE app.central_tickets SET invite_hash=$2 WHERE token_hash=$1")
        .bind(&hash)
        .bind(digest(code))
        .execute(&a.pool)
        .await?;
    view(State(a), h).await
}

#[derive(Deserialize, Default)]
struct JoinInput {
    #[serde(default)]
    invite: Option<String>,
    #[serde(default)]
    rules_version: Option<i32>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    answers: Vec<String>,
    #[serde(default)]
    username: Option<String>,
}

/// The address a password try is counted against (SEC-5): behind a proxy or
/// tunnel on this computer, the last entry it added to the forwarding header;
/// from anywhere else the header is ignored. IPv6 is cut to its /64.
fn client_address(peer: IpAddr, h: &HeaderMap) -> String {
    let name =
        std::env::var("SYNALOGUE_CLIENT_IP_HEADER").unwrap_or_else(|_| "x-forwarded-for".into());
    let forwarded = peer
        .to_canonical()
        .is_loopback()
        .then(|| {
            h.get_all(name.as_str())
                .iter()
                .filter_map(|v| v.to_str().ok())
                .next_back()
                .and_then(|v| v.rsplit(',').next())
                .and_then(|v| v.trim().parse::<IpAddr>().ok())
        })
        .flatten();
    match forwarded.unwrap_or(peer).to_canonical() {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => {
            let s = ip.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
    }
}

/// Count one try before checking it, so that parallel tries cannot slip past.
/// Returns the rows to remove again if the password was right.
async fn reserve_try(pool: &sqlx::PgPool, sub: &str, address: &str) -> Result<Vec<i64>, Error> {
    let mut tx = pool.begin().await?;
    let mut ids = Vec::new();
    for (key, limit) in [
        (format!("account:{sub}"), PER_ACCOUNT),
        (format!("address:{address}"), PER_ADDRESS),
    ] {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(&key)
            .execute(&mut *tx)
            .await?;
        let used: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM app.entry_attempts WHERE key=$1 AND at > now() - interval '15 minutes'",
        )
        .bind(&key)
        .fetch_one(&mut *tx)
        .await?;
        if used >= limit {
            return Err(too_many(
                "입장 비밀번호를 여러 번 틀렸습니다. 15분 뒤에 다시 시도해 주세요.",
            ));
        }
        ids.push(
            sqlx::query_scalar("INSERT INTO app.entry_attempts(key) VALUES($1) RETURNING id")
                .bind(&key)
                .fetch_one(&mut *tx)
                .await?,
        );
    }
    tx.commit().await?;
    Ok(ids)
}

/// Returns the stored hash the password matched.
async fn check_password(
    a: &App,
    address: &str,
    sub: &str,
    typed: Option<&str>,
) -> Result<String, Error> {
    let entry: Entry = sqlx::query_as(ENTRY).fetch_one(&a.pool).await?;
    let typed = typed
        .filter(|p| !p.is_empty())
        .ok_or_else(|| bad("입장 비밀번호를 입력해 주세요."))?;
    let hash = entry
        .password_hash
        .ok_or_else(|| conflict("입장 조건이 바뀌었습니다. 다시 시도해 주세요."))?;
    let tries = reserve_try(&a.pool, sub, address).await?;
    match login::verify_password(typed.to_string(), hash.clone()).await {
        Ok(()) => {
            sqlx::query("DELETE FROM app.entry_attempts WHERE id = ANY($1)")
                .bind(&tries)
                .execute(&a.pool)
                .await?;
            Ok(hash)
        }
        Err(e) if e.0 == StatusCode::UNAUTHORIZED => Err(Error(
            StatusCode::FORBIDDEN,
            "입장 비밀번호가 올바르지 않습니다.",
        )),
        Err(e) => Err(e),
    }
}

async fn join(
    State(a): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    h: HeaderMap,
    Json(x): Json<JoinInput>,
) -> Result<Response, Error> {
    same_origin(&a, &h)?;
    let (ticket_hash, mut t) = ticket(&a, &h).await?;
    let s = settings(&a.pool).await?;
    if s.mode() == "local" {
        return Err(missing());
    }
    if let Some(code) = x
        .invite
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty() && c.len() <= 256)
    {
        t.invite_hash = Some(digest(code));
        sqlx::query("UPDATE app.central_tickets SET invite_hash=$2 WHERE token_hash=$1")
            .bind(&ticket_hash)
            .bind(&t.invite_hash)
            .execute(&a.pool)
            .await?;
    }
    // The password is checked first and outside the lock: Argon2 is slow.
    let password = {
        let mut tx = a.pool.begin().await?;
        let g = gate(&mut tx, &s, &t.sub, t.invite_hash.as_deref()).await?;
        drop(tx);
        if g.state == "open" && g.screened() && g.entry.password_enabled {
            let address = client_address(peer.ip(), &h);
            Some(check_password(&a, &address, &t.sub, x.password.as_deref()).await?)
        } else {
            None
        }
    };

    let mut tx = a.pool.begin().await?;
    // Every join of this server waits here: seats, invite uses and names are
    // counted one at a time (ENT-4, ENT-8).
    sqlx::query("SELECT id FROM app.entry_settings FOR UPDATE")
        .execute(&mut *tx)
        .await?;
    let member: Option<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM app.central_accounts WHERE sub=$1")
            .bind(&t.sub)
            .fetch_optional(&mut *tx)
            .await?;
    if member.is_some() {
        return Err(conflict(
            "이미 참여한 서버입니다. SynaLogue 계정으로 다시 로그인해 주세요.",
        ));
    }
    let g = gate(&mut tx, &s, &t.sub, t.invite_hash.as_deref()).await?;
    match g.state {
        "open" | "approved" => {}
        "pending" => return Ok(Json(json!({"status": "pending"})).into_response()),
        other => return Err(blocked(other)),
    }
    // ENT-3: each condition that is on, whatever the screen showed.
    if g.needs_rules() && x.rules_version != Some(g.entry.rules_version) {
        return Err(bad("서버 규칙을 읽고 동의해 주세요."));
    }
    if g.screened() && g.entry.password_enabled && password != g.entry.password_hash {
        return Err(bad("입장 비밀번호를 입력해 주세요."));
    }
    let answers: Vec<Value> = if g.screened() && g.entry.questions_enabled {
        let answers: Vec<&str> = x.answers.iter().map(|a| a.trim()).collect();
        if answers.len() != g.entry.questions.len()
            || answers
                .iter()
                .any(|a| a.is_empty() || a.chars().count() > ANSWER_CHARS)
        {
            return Err(bad("모든 질문에 500자 이내로 답해 주세요."));
        }
        g.entry
            .questions
            .iter()
            .zip(answers)
            .map(|(q, a)| json!({"question": q, "answer": a}))
            .collect()
    } else {
        Vec::new()
    };
    let rules_version = g.needs_rules().then_some(g.entry.rules_version);
    let wanted = x
        .username
        .as_deref()
        .map(|u| u.trim().to_ascii_lowercase())
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| local_username(&t.username));
    let display: String = t.display_name.trim().chars().take(60).collect();
    let display = if display.is_empty() {
        wanted.clone()
    } else {
        display
    };

    if g.screened() && g.entry.approval_enabled {
        sqlx::query(
            "INSERT INTO app.entry_requests(sub,username,display_name,answers,rules_version,status)
             VALUES($1,$2,$3,$4,$5,'pending') ON CONFLICT DO NOTHING",
        )
        .bind(&t.sub)
        .bind(&t.username)
        .bind(&display)
        .bind(Value::Array(answers))
        .bind(rules_version)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        return Ok(Json(json!({"status": "pending"})).into_response());
    }

    // ENT-12.
    if !valid_username(&wanted) {
        return Err(bad(
            "사용자 이름은 영문 소문자, 숫자, 밑줄(_) 3~32자입니다.",
        ));
    }
    if username_taken(&mut tx, &wanted).await? {
        return Err(conflict(
            "이 서버에 같은 사용자 이름이 있습니다. 다른 이름을 골라 주세요.",
        ));
    }
    let user: Uuid = sqlx::query_scalar("INSERT INTO app.users(email) VALUES(NULL) RETURNING id")
        .fetch_one(&mut *tx)
        .await?;
    if g.invited && !g.owner {
        let claimed: bool = sqlx::query_scalar("SELECT app.claim_invite($1,$2)")
            .bind(&t.invite_hash)
            .bind(user)
            .fetch_one(&mut *tx)
            .await?;
        if !claimed {
            return Err(bad("초대 코드가 이미 모두 사용되었거나 만료되었습니다."));
        }
    }
    sqlx::query("SELECT set_config('app.user_id',$1,true)")
        .bind(user.to_string())
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO app.user_profiles(user_id,username,display_name) VALUES($1,$2,$3)")
        .bind(user)
        .bind(&wanted)
        .bind(&display)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO app.user_storage_quotas(user_id,quota_bytes) VALUES($1,$2)")
        .bind(user)
        .bind(g.entry.new_user_quota_bytes)
        .execute(&mut *tx)
        .await?;
    for q in [
        "INSERT INTO app.user_workspaces(owner_user_id,name) VALUES($1,'내 서버')",
        "INSERT INTO app.vaults(owner_user_id) VALUES($1)",
        "INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'central.join',$1)",
    ] {
        sqlx::query(q).bind(user).execute(&mut *tx).await?;
    }
    sqlx::query(
        "INSERT INTO app.central_accounts(user_id,sub,username,sgen,cgen) VALUES($1,$2,$3,$4,$5)",
    )
    .bind(user)
    .bind(&t.sub)
    .bind(&t.username)
    .bind(t.sgen)
    .bind(t.cgen)
    .execute(&mut *tx)
    .await?;
    if let Some(version) = rules_version {
        sqlx::query("INSERT INTO app.rule_acceptances(user_id,version) VALUES($1,$2)")
            .bind(user)
            .bind(version)
            .execute(&mut *tx)
            .await?;
    }
    if let Some((request, _, _)) = g.request.filter(|r| r.1 == "approved") {
        sqlx::query("UPDATE app.entry_requests SET status='joined' WHERE id=$1")
            .bind(request)
            .execute(&mut *tx)
            .await?;
    } else if !answers.is_empty() {
        sqlx::query(
            "INSERT INTO app.entry_requests(sub,username,display_name,answers,rules_version,status,decided_at)
             VALUES($1,$2,$3,$4,$5,'joined',now())",
        )
        .bind(&t.sub)
        .bind(&t.username)
        .bind(&display)
        .bind(Value::Array(answers))
        .bind(rules_version)
        .execute(&mut *tx)
        .await?;
    }
    claim_first_admin(&mut tx, user, &t.sub).await?;
    sqlx::query("DELETE FROM app.central_tickets WHERE token_hash=$1")
        .bind(&ticket_hash)
        .execute(&mut *tx)
        .await?;
    let clear = cookie(TICKET_COOKIE, "", "/api/v1/central", "Strict", 0);
    let response = match (t.app_port, t.app_challenge, t.app_state) {
        (Some(port), Some(challenge), Some(state)) => {
            let code = new_app_code(&mut tx, user, &challenge, t.sgen).await?;
            // The session is made when the app exchanges the code.
            Json(json!({"status": "joined", "redirect": app_callback(port, &code, &state)}))
                .into_response()
        }
        _ => {
            let token =
                session::insert(&mut tx, user, client_label(&h), "web", Some(t.sgen)).await?;
            let mut response = Json(json!({"status": "joined"})).into_response();
            if let Ok(value) = HeaderValue::from_str(&session_cookie(&token, 604800)) {
                response.headers_mut().append(header::SET_COOKIE, value);
            }
            response
        }
    };
    tx.commit().await?;
    Ok(with_cookie(response, &clear))
}

async fn overview(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _) = operator(&a, &h).await?;
    let s = settings(&mut *tx).await?;
    let v: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object(
           'entry', (SELECT to_jsonb(e) - 'password_hash' - 'id'
                       || jsonb_build_object('has_password', e.password_hash IS NOT NULL)
                       FROM app.entry_settings e),
           'requests', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.created_at) FROM (
                SELECT id,username,display_name,answers,created_at FROM app.entry_requests
                 WHERE status='pending' ORDER BY created_at LIMIT 200) r), '[]'),
           'bans', coalesce((SELECT jsonb_agg(to_jsonb(b) ORDER BY b.created_at) FROM (
                SELECT sub,username,created_at FROM app.central_bans ORDER BY created_at DESC LIMIT 200) b), '[]'),
           'members', (SELECT count(*) FROM app.users WHERE state<>'deleted'),
           'unlinked', (SELECT count(*) FROM app.users u WHERE state<>'deleted'
                AND NOT EXISTS(SELECT 1 FROM app.central_accounts c WHERE c.user_id=u.id)),
           'linked', coalesce((SELECT jsonb_agg(jsonb_build_object('user_id',c.user_id,'username',p.username)
                ORDER BY p.username) FROM app.central_accounts c
                JOIN app.user_profiles p ON p.user_id=c.user_id), '[]'))",
    )
    .fetch_one(&mut *tx)
    .await?;
    let mut v = v;
    v["server"] = json!({
        "mode": s.mode(),
        "registered": s.server_id.is_some(),
        "id": s.server_id,
        "registry": s.registry_url,
        "origin": s.origin,
        "state": s.server_state,
        "reason": s.state_reason,
        "ends_at": s.ends_epoch,
        "ended": s.ended,
        "name": s.name,
        "description": s.description,
        "language": s.language,
        "listed": s.listed,
        "listed_confirmed": s.listed_confirmed,
        "hidden_reason": s.hidden_reason,
        "pending_review": s.pending_review,
        "owner_username": s.owner_username,
        "last_ok_at": s.last_ok_epoch,
        "last_error": s.last_error,
    });
    Ok(Json(v))
}

#[derive(Deserialize)]
struct EntryInput {
    rules_enabled: bool,
    #[serde(default)]
    rules_text: String,
    /// ENT-9: ask existing members to agree again.
    #[serde(default)]
    reconsent: bool,
    password_enabled: bool,
    #[serde(default)]
    password: String,
    questions_enabled: bool,
    #[serde(default)]
    questions: Vec<String>,
    approval_enabled: bool,
    capacity_enabled: bool,
    capacity_max: i32,
    new_user_quota_bytes: i64,
}

/// Tell the registry which conditions are on. The settings are saved either way.
async fn publish(a: &App, body: Value) -> Result<(), String> {
    let s = settings(&a.pool).await.map_err(|e| e.1.to_string())?;
    if s.server_id.is_none() {
        return Ok(());
    }
    let registry = server::client(&s, &Files::from_env()).map_err(|e| e.to_string())?;
    let v = registry
        .call(Method::PATCH, "/v1/servers/self", Some(&body))
        .await
        .map_err(|e| e.to_string())?;
    server::apply_server(&a.pool, &v)
        .await
        .map_err(|e| e.to_string())
}

async fn save_entry(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<EntryInput>,
) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (mut tx, user) = operator(&a, &h).await?;
    let text = x.rules_text.trim();
    let questions: Vec<String> = x
        .questions
        .iter()
        .map(|q| q.trim().to_string())
        .filter(|q| !q.is_empty())
        .collect();
    if text.chars().count() > 5000 || (x.rules_enabled && text.is_empty()) {
        return Err(bad("규칙은 1~5000자로 입력해 주세요."));
    }
    if questions.len() > MAX_QUESTIONS
        || questions.iter().any(|q| q.chars().count() > QUESTION_CHARS)
        || (x.questions_enabled && questions.is_empty())
    {
        return Err(bad("질문은 1~5개, 각 200자까지입니다."));
    }
    if !(1..=100_000).contains(&x.capacity_max) {
        return Err(bad("최대 인원은 1~100000명입니다."));
    }
    if !(1_000_000..=1_000_000_000_000).contains(&x.new_user_quota_bytes) {
        return Err(bad("새 사용자 저장 공간은 1MB~1TB 사이여야 합니다."));
    }
    let old: Entry = sqlx::query_as(&format!("{ENTRY} FOR UPDATE"))
        .fetch_one(&mut *tx)
        .await?;
    let password_hash = if x.password.is_empty() {
        old.password_hash.clone()
    } else {
        if !(4..=128).contains(&x.password.chars().count()) {
            return Err(bad("입장 비밀번호는 4~128자입니다."));
        }
        let password = x.password.clone();
        Some(
            tokio::task::spawn_blocking(move || {
                Argon2::default()
                    .hash_password(password.as_bytes(), &SaltString::generate(&mut OsRng))
                    .map(|h| h.to_string())
            })
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| bad("비밀번호를 처리할 수 없습니다."))?,
        )
    };
    if x.password_enabled && password_hash.is_none() {
        return Err(bad("입장 비밀번호를 정해 주세요."));
    }
    let changed = text != old.rules_text || (x.rules_enabled && !old.rules_enabled);
    let version = old.rules_version + i32::from(changed);
    sqlx::query(
        "UPDATE app.entry_settings SET rules_enabled=$1, rules_text=$2, rules_version=$3,
            rules_required_version = CASE WHEN NOT $1 THEN 0 WHEN $4 THEN $3 ELSE rules_required_version END,
            password_enabled=$5, password_hash=$6, questions_enabled=$7, questions=$8,
            approval_enabled=$9, capacity_enabled=$10, capacity_max=$11, new_user_quota_bytes=$12",
    )
    .bind(x.rules_enabled)
    .bind(text)
    .bind(version)
    .bind(x.reconsent && x.rules_enabled)
    .bind(x.password_enabled)
    .bind(password_hash)
    .bind(x.questions_enabled)
    .bind(&questions)
    .bind(x.approval_enabled)
    .bind(x.capacity_enabled)
    .bind(x.capacity_max)
    .bind(x.new_user_quota_bytes)
    .execute(&mut *tx)
    .await?;
    if x.rules_enabled {
        // The operator who wrote them is not asked again.
        sqlx::query("INSERT INTO app.rule_acceptances(user_id,version) VALUES($1,$2) ON CONFLICT DO NOTHING")
            .bind(user)
            .bind(version)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'central.entry_settings',$1)")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    let conditions = sqlx::query_as::<_, Entry>(ENTRY)
        .fetch_one(&mut *tx)
        .await?
        .conditions();
    tx.commit().await?;
    let warning = publish(&a, json!({"entry_conditions": conditions}))
        .await
        .err()
        .map(|e| format!("저장했지만 중앙 목록에는 아직 반영하지 못했습니다: {e}"));
    Ok(Json(json!({"warning": warning})))
}

#[derive(Deserialize)]
struct ServerInput {
    name: Option<String>,
    description: Option<String>,
    language: Option<String>,
    listed: Option<bool>,
    #[serde(default)]
    confirm_listing: bool,
}

async fn save_server(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<ServerInput>,
) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (mut tx, user) = operator(&a, &h).await?;
    let s = settings(&mut *tx).await?;
    if s.server_id.is_none() {
        return Err(missing());
    }
    let listing = x.listed == Some(true) && !s.listed;
    if listing && s.server_state.as_deref() == Some("pending") {
        return Err(conflict(
            "서버가 승인되기 전에는 목록에 공개할 수 없습니다.",
        ));
    }
    // ENT-13: the first time, show what newcomers will get.
    if listing && !s.listed_confirmed && !x.confirm_listing {
        let entry: Entry = sqlx::query_as(ENTRY).fetch_one(&mut *tx).await?;
        return Ok(Json(json!({
            "need_confirm": true,
            "conditions": entry.conditions(),
            "quota": entry.new_user_quota_bytes,
        })));
    }
    let entry: Entry = sqlx::query_as(ENTRY).fetch_one(&mut *tx).await?;
    let mut body = json!({"entry_conditions": entry.conditions()});
    for (key, value) in [
        ("name", x.name),
        ("description", x.description),
        ("language", x.language),
    ] {
        if let Some(value) = value {
            body[key] = json!(value.trim());
        }
    }
    if let Some(listed) = x.listed {
        body["listed"] = json!(listed);
    }
    sqlx::query("INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'central.server_settings',$1)")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    publish(&a, body).await.map_err(|e| {
        eprintln!("central: could not change server settings: {e}");
        Error(
            StatusCode::BAD_GATEWAY,
            "중앙이 변경을 받아들이지 않았습니다. 이름·소개 규칙을 확인하거나 잠시 후 다시 시도해 주세요.",
        )
    })?;
    if listing {
        sqlx::query("UPDATE app.central_settings SET listed_confirmed=true")
            .execute(&a.pool)
            .await?;
    }
    Ok(Json(json!({})))
}

async fn check_now(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (tx, _) = operator(&a, &h).await?;
    drop(tx);
    let error = match server::poll(&a.pool, &Files::from_env()).await {
        Ok(changed) => {
            if changed {
                let _ = a.updates.send(Uuid::nil());
            }
            None
        }
        Err(e) => Some(e.to_string()),
    };
    Ok(Json(json!({"error": error})))
}

#[derive(Deserialize)]
struct Decision {
    approve: bool,
}

async fn decide(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(x): Json<Decision>,
) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (mut tx, user) = operator(&a, &h).await?;
    let done = sqlx::query(
        "UPDATE app.entry_requests SET status=$2, decided_at=now(), decided_by=$3
          WHERE id=$1 AND status='pending'",
    )
    .bind(id)
    .bind(if x.approve { "approved" } else { "rejected" })
    .bind(user)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(conflict(
            "이미 처리했거나 없는 신청입니다. 목록을 새로고침해 주세요.",
        ));
    }
    sqlx::query("INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,$2,$3)")
        .bind(user)
        .bind(if x.approve {
            "central.request.approve"
        } else {
            "central.request.reject"
        })
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
struct Ban {
    #[serde(default)]
    user_id: Option<Uuid>,
    #[serde(default)]
    request_id: Option<Uuid>,
}

/// ENT-11: shut a central account out of this server, member or applicant.
async fn ban(State(a): State<App>, h: HeaderMap, Json(x): Json<Ban>) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (mut tx, operator_id) = operator(&a, &h).await?;
    let (sub, username): (String, String) = match (x.user_id, x.request_id) {
        (Some(user), None) => {
            if user == operator_id {
                return Err(forbidden());
            }
            sqlx::query_as("SELECT sub,username FROM app.central_accounts WHERE user_id=$1")
                .bind(user)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(missing)?
        }
        (None, Some(request)) => {
            sqlx::query_as("SELECT sub,username FROM app.entry_requests WHERE id=$1")
                .bind(request)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(missing)?
        }
        _ => return Err(bad("차단할 사용자를 하나 지정해 주세요.")),
    };
    sqlx::query(
        "INSERT INTO app.central_bans(sub,username,created_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    )
    .bind(&sub)
    .bind(&username)
    .bind(operator_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE app.entry_requests SET status='rejected', decided_at=now(), decided_by=$2
          WHERE sub=$1 AND status IN ('pending','approved')",
    )
    .bind(&sub)
    .bind(operator_id)
    .execute(&mut *tx)
    .await?;
    if let Some(user) = x.user_id {
        sqlx::query("UPDATE app.users SET state='suspended' WHERE id=$1 AND state='active'")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM app.auth_sessions WHERE user_id=$1")
            .bind(user)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        "INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'central.ban',$2)",
    )
    .bind(operator_id)
    .bind(x.user_id.or(x.request_id))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let _ = a.updates.send(Uuid::nil());
    Ok(Json(json!({})))
}

async fn unban(
    State(a): State<App>,
    h: HeaderMap,
    Path(sub): Path<String>,
) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (mut tx, user) = operator(&a, &h).await?;
    sqlx::query("DELETE FROM app.central_bans WHERE sub=$1")
        .bind(&sub)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'central.unban',$1)",
    )
    .bind(user)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sec_5_reads_the_forwarding_header_only_from_this_computer() {
        let mut h = HeaderMap::new();
        h.insert(
            "x-forwarded-for",
            HeaderValue::from_static("1.1.1.1, 2001:db8:1:2:3:4:5:6"),
        );
        let local: IpAddr = "127.0.0.1".parse().unwrap();
        let outside: IpAddr = "203.0.113.9".parse().unwrap();
        assert_eq!(client_address(local, &h), "2001:db8:1:2::/64");
        assert_eq!(client_address(outside, &h), "203.0.113.9");
        assert_eq!(client_address(local, &HeaderMap::new()), "127.0.0.1");
    }
}
