use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;

#[derive(Debug)]
pub(crate) struct Error(pub(crate) StatusCode, pub(crate) &'static str);

pub(crate) fn bad(msg: &'static str) -> Error {
    Error(StatusCode::BAD_REQUEST, msg)
}

pub(crate) fn conflict(msg: &'static str) -> Error {
    Error(StatusCode::CONFLICT, msg)
}

pub(crate) fn forbidden() -> Error {
    Error(StatusCode::FORBIDDEN, "접근 권한이 없습니다.")
}

pub(crate) fn missing() -> Error {
    Error(StatusCode::NOT_FOUND, "항목을 찾을 수 없습니다.")
}

pub(crate) fn unauthorized() -> Error {
    Error(StatusCode::UNAUTHORIZED, "로그인이 필요합니다.")
}

pub(crate) fn too_many(msg: &'static str) -> Error {
    Error(StatusCode::TOO_MANY_REQUESTS, msg)
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error": self.1}))).into_response()
    }
}

impl From<sqlx::Error> for Error {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => missing(),
            sqlx::Error::Database(ref d) if d.is_unique_violation() => {
                conflict("이미 사용 중입니다.")
            }
            sqlx::Error::Database(ref d)
                if d.code().as_deref() == Some("P0001")
                    && d.message() == "vault_storage_quota_exceeded" =>
            {
                conflict("저장 용량 한도를 초과했습니다.")
            }
            sqlx::Error::Database(ref d)
                if d.code().as_deref() == Some("22023")
                    && matches!(d.message(), "vault_path_too_deep" | "vault_path_too_long") =>
            {
                bad("폴더 경로 깊이 또는 길이가 허용 한도를 초과했습니다.")
            }
            sqlx::Error::Database(ref d)
                if d.is_check_violation() || d.is_foreign_key_violation() =>
            {
                bad("입력값을 확인하세요.")
            }
            sqlx::Error::Database(ref d) if d.code().as_deref() == Some("42501") => forbidden(),
            _ => {
                eprintln!(
                    "database: {:?} {}",
                    e.as_database_error().map(|d| d.message()),
                    e.as_database_error()
                        .and_then(|d| d.code())
                        .unwrap_or_default()
                );
                Error(StatusCode::INTERNAL_SERVER_ERROR, "처리하지 못했습니다.")
            }
        }
    }
}
