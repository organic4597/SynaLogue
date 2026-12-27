//! The one access check, asked by every entrance (web and app sessions, agents,
//! MCP, LiveSync, realtime connections, downloads, token issue and sign-in).
//! The rules themselves are `app.access_denial` in the database; this file only
//! turns its answer into an error that says what happened and what to do next.

use axum::http::StatusCode;
use uuid::Uuid;

use super::{db::Tx, error::Error};

/// (code, HTTP status, message). The codes are the database's answers, plus the
/// ones for refusing a new sign-in.
const DENIALS: &[(&str, StatusCode, &str)] = &[
    (
        "account_removed",
        StatusCode::UNAUTHORIZED,
        "로그인이 필요합니다.",
    ),
    (
        "signed_out",
        StatusCode::UNAUTHORIZED,
        "비밀번호가 바뀌었거나 모든 곳에서 로그아웃했습니다. 다시 로그인해 주세요.",
    ),
    (
        "suspended",
        StatusCode::FORBIDDEN,
        "이 서버의 운영자가 계정을 정지했습니다. 운영자에게 문의해 주세요.",
    ),
    (
        "central_disabled",
        StatusCode::FORBIDDEN,
        "SynaLogue 중앙 계정이 정지되어 들어올 수 없습니다. 중앙 계정의 안내를 확인해 주세요. 정지가 풀리면 다시 쓸 수 있고 문서는 그대로 있습니다.",
    ),
    (
        "central_deleting",
        StatusCode::FORBIDDEN,
        "SynaLogue 중앙 계정의 삭제를 요청한 상태입니다. 14일 안에 중앙 계정에 로그인해 삭제를 취소하면 다시 들어올 수 있습니다.",
    ),
    (
        "central_deleted",
        StatusCode::FORBIDDEN,
        "SynaLogue 중앙 계정이 삭제되었습니다. 이 서버의 문서는 남아 있습니다. 운영자에게 문의해 주세요.",
    ),
    (
        "central_unverified",
        StatusCode::FORBIDDEN,
        "중앙 서버에서 계정을 7일 넘게 확인하지 못해 접속을 멈췄습니다. 확인되면 자동으로 다시 열립니다. 계속되면 운영자에게 알려 주세요.",
    ),
    (
        "server_ended",
        StatusCode::FORBIDDEN,
        "이 서버는 이용이 종료되었습니다. 자료는 지워지지 않았습니다. 운영자에게 문의해 주세요.",
    ),
    (
        "server_closed",
        StatusCode::FORBIDDEN,
        "이 서버는 정지되어 새로 로그인할 수 없습니다. 운영자에게 문의해 주세요.",
    ),
    (
        "server_pending",
        StatusCode::FORBIDDEN,
        "이 서버는 중앙의 승인을 기다리고 있어 지금은 운영자만 들어올 수 있습니다. 승인된 뒤 다시 시도해 주세요.",
    ),
    (
        "not_linked",
        StatusCode::FORBIDDEN,
        "SynaLogue 중앙 계정이 연결되지 않은 계정입니다. 운영자에게 계정 연결을 요청해 주세요.",
    ),
    (
        "rules",
        StatusCode::FORBIDDEN,
        "이 서버의 규칙에 다시 동의해야 계속 쓸 수 있습니다.",
    ),
];

/// The error for a denial code. An unknown code is still a refusal.
pub(crate) fn denial(code: &str) -> Error {
    DENIALS.iter().find(|d| d.0 == code).map_or(
        Error(StatusCode::FORBIDDEN, "접근 권한이 없습니다."),
        |d| Error(d.1, d.2),
    )
}

/// Turn the database's answer (`NULL` = allowed) into a result.
pub(crate) fn enforce(answer: Option<String>) -> Result<(), Error> {
    match answer {
        None => Ok(()),
        Some(code) => Err(denial(&code)),
    }
}

/// The check for callers that have no web session: agents, LiveSync, tokens.
pub(crate) async fn require(tx: &mut Tx, user: Uuid) -> Result<(), Error> {
    let answer: Option<String> = sqlx::query_scalar("SELECT app.access_denial($1)")
        .bind(user)
        .fetch_one(&mut **tx)
        .await?;
    enforce(answer)
}
