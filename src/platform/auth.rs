use axum::{
    extract::Request,
    http::{HeaderMap, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use uuid::Uuid;

use super::{
    access,
    app::App,
    db::Tx,
    error::{Error, forbidden, unauthorized},
    http::digest,
};

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct AgentContext {
    pub(crate) session_id: Uuid,
    pub(crate) server_id: Uuid,
    pub(crate) slug: String,
    pub(crate) name: String,
    pub(crate) role: String,
    pub(crate) origin_label: String,
    pub(crate) scopes: Vec<String>,
    pub(crate) allowed_project_ids: Option<Vec<Uuid>>,
    pub(crate) allowed_note_ids: Vec<Uuid>,
}

impl AgentContext {
    pub(crate) fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|s| s == scope)
    }

    pub(crate) fn allows_project(&self, project_id: Option<Uuid>) -> bool {
        match (&self.allowed_project_ids, project_id) {
            (None, _) => true,
            (Some(_), None) => true,
            (Some(allowed), Some(pid)) => allowed.contains(&pid),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Actor {
    pub(crate) user_id: Uuid,
    pub(crate) agent: Option<AgentContext>,
}

impl Actor {
    pub(crate) fn agent_id(&self) -> Option<Uuid> {
        self.agent.as_ref().map(|a| a.session_id)
    }
}

type AgentSessionRow = (
    Uuid,
    String,
    String,
    String,
    String,
    Vec<String>,
    Option<Vec<Uuid>>,
    Vec<Uuid>,
    Option<String>,
);

/// What a token may do: the agent session scopes, narrowed to the consented ones.
pub(crate) fn effective_scopes(
    mut session: Vec<String>,
    granted: Option<&[String]>,
) -> Vec<String> {
    if let Some(granted) = granted {
        session.retain(|s| granted.contains(s));
    }
    session
}

pub(crate) fn bearer_token(h: &HeaderMap) -> Option<&str> {
    let raw = h.get("authorization")?.to_str().ok()?;
    let token = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))?
        .trim();
    if token.is_empty() { None } else { Some(token) }
}

pub(crate) fn resolve_public_origin(a: &App, h: &HeaderMap) -> String {
    if let Some(origin) = &a.public_origin {
        return origin.trim_end_matches('/').to_string();
    }
    let proto = h
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .filter(|p| *p == "https" || *p == "http")
        .unwrap_or("http");
    let host = h
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("127.0.0.1:39743");
    format!("{proto}://{host}")
}

/// The signed-in session, without the access check. Only for what a blocked
/// user must still be able to do: see why, accept new rules, and sign out.
/// Returns the transaction, user, session, session kind and the denial.
pub(crate) async fn session_only(
    a: &App,
    h: &HeaderMap,
) -> Result<(Tx, Uuid, Uuid, String, Option<String>), Error> {
    let token = h
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').find_map(|s| s.trim().strip_prefix("syna=")))
        .ok_or_else(unauthorized)?;
    let mut tx = a.pool.begin().await?;
    let (uid, sid, kind, denied): (Uuid, Uuid, String, Option<String>) = sqlx::query_as(
        "SELECT u.id,s.id,s.kind,app.access_denial(u.id,s.id) FROM app.users u JOIN app.auth_sessions s ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.state='active'",
    )
    .bind(digest(token))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(unauthorized)?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.session_id',$2,true)")
        .bind(uid.to_string())
        .bind(sid.to_string())
        .execute(&mut *tx)
        .await?;
    Ok((tx, uid, sid, kind, denied))
}

pub(crate) async fn auth(a: &App, h: &HeaderMap) -> Result<(Tx, Uuid), Error> {
    let (tx, uid, sid, kind, denied) = session_only(a, h).await?;
    access::enforce(denied)?;
    // An app session lives 30 days from its last use. Written outside `tx`,
    // which most reads never commit.
    if kind == "app" {
        sqlx::query(
            "UPDATE app.auth_sessions SET expires_at=now()+interval '30 days'
              WHERE id=$1 AND expires_at<now()+interval '30 days'-interval '1 minute'",
        )
        .bind(sid)
        .execute(&a.pool)
        .await?;
    }
    Ok((tx, uid))
}

pub(crate) async fn auth_agent(a: &App, h: &HeaderMap) -> Result<(Tx, Actor), Error> {
    let token = bearer_token(h).ok_or_else(unauthorized)?;
    let mut tx = a.pool.begin().await?;

    // Step 1: Look up token in server-only table before setting user_id GUC.
    let tok_row: Option<(Uuid, Uuid, Option<Vec<String>>)> = sqlx::query_as(
        "SELECT agent_session_id, owner_user_id, scopes
         FROM app.agent_tokens
         WHERE access_hash = $1
           AND revoked_at IS NULL
           AND access_expires_at > now()",
    )
    .bind(digest(token))
    .fetch_optional(&mut *tx)
    .await?;

    let (session_id, owner_user_id, granted) = tok_row.ok_or_else(unauthorized)?;

    // Step 2: Set RLS context to the owning user so every subsequent query runs under full RLS.
    sqlx::query(
        "SELECT set_config('app.user_id', $1, true),
                set_config('app.session_id', $2, true),
                set_config('app.agent_session_id', $2, true)",
    )
    .bind(owner_user_id.to_string())
    .bind(session_id.to_string())
    .execute(&mut *tx)
    .await?;

    // Step 3: Load agent session & verify owner account is active.
    let session_row: Option<AgentSessionRow> = sqlx::query_as(
        "SELECT s.server_id, s.slug, s.name, s.role, s.origin_label,
                s.scopes, s.allowed_project_ids, s.allowed_note_ids,
                app.access_denial(s.owner_user_id)
         FROM app.agent_sessions s
         JOIN app.users u ON u.id = s.owner_user_id
         WHERE s.id = $1
           AND s.owner_user_id = $2
           AND s.revoked_at IS NULL
           AND u.state = 'active'",
    )
    .bind(session_id)
    .bind(owner_user_id)
    .fetch_optional(&mut *tx)
    .await?;

    let (
        server_id,
        slug,
        name,
        role,
        origin_label,
        scopes,
        allowed_project_ids,
        allowed_note_ids,
        denied,
    ) = session_row.ok_or_else(unauthorized)?;
    access::enforce(denied)?;

    // Re-check owner live server membership (intersection with owner current RLS)
    let is_member: bool = sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1 FROM app.team_server_roster
           WHERE server_id = $1 AND user_id = $2 AND active
         )",
    )
    .bind(server_id)
    .bind(owner_user_id)
    .fetch_one(&mut *tx)
    .await?;
    if !is_member {
        return Err(forbidden());
    }

    // Check server-level Kill Switch
    let killed: bool = sqlx::query_scalar(
        "SELECT COALESCE(
           (SELECT kill_switch FROM app.server_agent_settings WHERE server_id = $1),
           false
         )",
    )
    .bind(server_id)
    .fetch_one(&mut *tx)
    .await?;
    if killed {
        return Err(Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "이 서버의 에이전트 활동이 관리자에 의해 일시 중지되었습니다.",
        ));
    }

    sqlx::query(
        "UPDATE app.agent_sessions
         SET last_seen_at = now(),
             status = CASE WHEN status = 'offline' THEN 'online' ELSE status END
         WHERE id = $1",
    )
    .bind(session_id)
    .execute(&mut *tx)
    .await?;

    Ok((
        tx,
        Actor {
            user_id: owner_user_id,
            agent: Some(AgentContext {
                session_id,
                server_id,
                slug,
                name,
                role,
                origin_label,
                scopes: effective_scopes(scopes, granted.as_deref()),
                allowed_project_ids,
                allowed_note_ids,
            }),
        },
    ))
}

pub(crate) async fn auth_actor(a: &App, h: &HeaderMap) -> Result<(Tx, Actor), Error> {
    if bearer_token(h).is_some() {
        return auth_agent(a, h).await;
    }
    let (tx, uid) = auth(a, h).await?;
    Ok((
        tx,
        Actor {
            user_id: uid,
            agent: None,
        },
    ))
}

pub(crate) async fn guard(r: Request, next: Next) -> Response {
    let write = r.method() != Method::GET && r.method() != Method::HEAD;
    let path = r.uri().path();
    let is_token_exchange = matches!(
        path,
        "/agent-sessions/exchange"
            | "/agent-sessions/refresh"
            | "/api/v1/agent-sessions/exchange"
            | "/api/v1/agent-sessions/refresh"
            | "/oauth/token"
            | "/mcp"
    );
    let has_bearer = bearer_token(r.headers()).is_some();
    if write
        && !has_bearer
        && !is_token_exchange
        && r.headers().get("x-synalogue").and_then(|v| v.to_str().ok()) != Some("1")
    {
        return forbidden().into_response();
    }
    let mut res = next.run(r).await;
    res.headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    res
}
