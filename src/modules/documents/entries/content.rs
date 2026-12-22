use axum::body::{Body, to_bytes};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::Value;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict};

use super::super::attachments::encode_rfc5987_utf8;
use super::store;

pub(super) async fn download(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Response, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let (name, kind, content, version) = store::load_content(&mut tx, id).await?;
    if kind == "folder" {
        return Err(conflict("폴더에는 파일 내용이 없습니다."));
    }
    let bytes = content.unwrap_or_default();
    tx.commit().await?;

    let disposition = format!(
        "attachment; filename=\"download.bin\"; filename*=UTF-8''{}",
        encode_rfc5987_utf8(&name)
    );
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&disposition)
            .unwrap_or_else(|_| HeaderValue::from_static("attachment; filename=\"download.bin\"")),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::ETAG,
        HeaderValue::from_str(&format!("\"{version}\""))
            .unwrap_or_else(|_| HeaderValue::from_static("\"1\"")),
    );
    Ok(response)
}

pub(super) async fn upload(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    body: Body,
) -> Result<Response, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let (name, kind, _version) = store::content_meta(&mut tx, id).await?;
    if store::is_projected(&mut tx, id).await? {
        return Err(conflict(
            "이 파일은 노트에서 투영되었습니다. 노트 API로 수정하세요.",
        ));
    }
    tx.commit().await?;

    if kind == "folder" {
        return Err(conflict("폴더에는 파일 내용을 쓸 수 없습니다."));
    }
    ensure_identity_encoding(&h)?;
    let expected_version = parse_if_match(&h)?;
    let limit = synalogue_vault_core::content_limit(&name);
    let bytes = to_bytes(body, limit).await.map_err(|_| {
        Error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "파일 크기가 허용 한도를 초과했습니다.",
        )
    })?;

    let (mut tx, _uid) = auth(&a, &h).await?;
    let (_name, kind, version) = store::lock_content_meta(&mut tx, id).await?;
    if kind == "folder" {
        return Err(conflict("폴더에는 파일 내용을 쓸 수 없습니다."));
    }
    if version != expected_version {
        return Err(Error(
            StatusCode::PRECONDITION_FAILED,
            "파일 버전이 일치하지 않습니다.",
        ));
    }
    let entry = store::update_content(&mut tx, id, &bytes).await?;
    tx.commit().await?;

    let response_version = entry
        .get("version")
        .and_then(Value::as_i64)
        .unwrap_or(i64::from(version) + 1);
    let mut response = (StatusCode::OK, axum::Json(entry)).into_response();
    response.headers_mut().insert(
        header::ETAG,
        HeaderValue::from_str(&format!("\"{response_version}\""))
            .unwrap_or_else(|_| HeaderValue::from_static("\"1\"")),
    );
    Ok(response)
}

fn ensure_identity_encoding(h: &HeaderMap) -> Result<(), Error> {
    let mut values = h.get_all(header::CONTENT_ENCODING).iter();
    if let Some(value) = values.next() {
        let identity = value
            .to_str()
            .ok()
            .is_some_and(|raw| raw.trim().eq_ignore_ascii_case("identity"));
        if values.next().is_some() || !identity {
            return Err(Error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "identity가 아닌 Content-Encoding은 지원하지 않습니다.",
            ));
        }
    }
    Ok(())
}

fn parse_if_match(h: &HeaderMap) -> Result<i32, Error> {
    let mut values = h.get_all(header::IF_MATCH).iter();
    let Some(value) = values.next() else {
        return Err(Error(
            StatusCode::PRECONDITION_REQUIRED,
            "If-Match 헤더가 필요합니다.",
        ));
    };
    if values.next().is_some() {
        return Err(bad("If-Match 헤더는 정확히 하나여야 합니다."));
    }
    let raw = value
        .to_str()
        .map_err(|_| bad("If-Match 헤더 형식이 올바르지 않습니다."))?;
    let inner = raw
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .ok_or_else(|| bad("If-Match 헤더 형식이 올바르지 않습니다."))?;
    if inner.is_empty()
        || !inner.bytes().all(|byte| byte.is_ascii_digit())
        || inner == "0"
        || (inner.len() > 1 && inner.starts_with('0'))
    {
        return Err(bad("If-Match 헤더 형식이 올바르지 않습니다."));
    }
    inner
        .parse::<i32>()
        .ok()
        .filter(|version| *version >= 1)
        .ok_or_else(|| bad("If-Match 헤더 형식이 올바르지 않습니다."))
}
