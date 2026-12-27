use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use std::fmt;
use uuid::Uuid;

use crate::platform::{App, Error, bad, conflict, digest, forbidden, missing};

use super::config::{
    MAX_CODE_LEN, MAX_INVITE_LEN, MAX_STATE_LEN, OAuthConfig, Provider, STATE_COOKIE_NAME,
    STATE_TTL_SECONDS, load_active_config,
};
use super::providers::{exchange_github, exchange_google};
use super::provisioning::{login_existing_user, signup_with_invite};
use super::security::{
    build_authorize_url, build_callback_redirect, build_state_cookie, ct_eq, extract_cookie,
    generate_random_token, hash_state, normalize_optional_str, pkce_challenge,
    validate_display_name, validate_username,
};

#[derive(Deserialize, Default)]
pub(super) struct StartInput {
    #[serde(default)]
    pub(super) invite: Option<String>,
    #[serde(default)]
    pub(super) username: Option<String>,
    #[serde(default)]
    pub(super) display_name: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CallbackQuery {
    #[serde(default)]
    pub(super) code: Option<String>,
    #[serde(default)]
    pub(super) state: Option<String>,
    #[serde(default)]
    pub(super) error: Option<String>,
}

pub(super) struct ValidatedStart {
    pub(super) invite_hash: Option<Vec<u8>>,
    pub(super) desired_username: Option<String>,
    pub(super) desired_display_name: Option<String>,
}

pub(super) struct ConsumedState {
    pub(super) pkce_verifier: String,
    pub(super) invite_hash: Option<Vec<u8>>,
    pub(super) desired_username: Option<String>,
    pub(super) desired_display_name: Option<String>,
}

impl fmt::Debug for ConsumedState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConsumedState")
            .field("pkce_verifier", &"[REDACTED]")
            .field("has_invite", &self.invite_hash.is_some())
            .field("desired_username", &self.desired_username)
            .field("desired_display_name", &self.desired_display_name)
            .finish()
    }
}

pub(super) async fn list_providers() -> Result<Json<Value>, Error> {
    let providers = OAuthConfig::from_env()
        .map(|cfg| cfg.enabled_providers())
        .unwrap_or_default();
    Ok(Json(json!(providers)))
}

pub(super) async fn start_oauth(
    State(a): State<App>,
    Path(provider_raw): Path<String>,
    Json(input): Json<StartInput>,
) -> Result<Response, Error> {
    let provider = Provider::parse(&provider_raw).ok_or_else(missing)?;
    let config = load_active_config(provider)?;
    let validated = validate_start_input(input)?;
    if validated.invite_hash.is_some() {
        crate::modules::central::require_local_signup(&a.pool).await?;
    } else {
        crate::modules::central::require_local_login(&a.pool).await?;
    }

    let state = generate_random_token()?;
    let pkce_verifier = generate_random_token()?;
    let challenge = pkce_challenge(&pkce_verifier);
    let hashed_state = hash_state(&state);
    let authorize_url = build_authorize_url(&config, provider, &state, &challenge)?;

    sqlx::query("SELECT app.oauth_create_state($1, $2, $3, $4, $5, $6, $7)")
        .bind(&hashed_state)
        .bind(provider.as_str())
        .bind(&pkce_verifier)
        .bind(validated.invite_hash.as_deref())
        .bind(validated.desired_username.as_deref())
        .bind(validated.desired_display_name.as_deref())
        .bind(STATE_TTL_SECONDS)
        .execute(&a.pool)
        .await?;

    let cookie_value =
        HeaderValue::from_str(&build_state_cookie(&state, config.is_secure_origin()))
            .map_err(|_| bad("OAuth 상태 쿠키를 생성할 수 없습니다."))?;

    let mut response = (StatusCode::OK, Json(json!({ "url": authorize_url }))).into_response();
    let headers = response.headers_mut();
    headers.append(header::SET_COOKIE, cookie_value);
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    Ok(response)
}

pub(super) async fn callback_oauth(
    State(a): State<App>,
    h: HeaderMap,
    Path(provider_raw): Path<String>,
    Query(query): Query<CallbackQuery>,
) -> Result<Response, Error> {
    let provider = Provider::parse(&provider_raw).ok_or_else(missing)?;
    let config = load_active_config(provider)?;
    let creds = config
        .credentials(provider)
        .ok_or_else(|| bad("해당 OAuth 제공자가 활성화되어 있지 않습니다."))?;

    let cookie_state = extract_cookie(&h, STATE_COOKIE_NAME)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_STATE_LEN);

    let query_state = query
        .state
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_STATE_LEN);

    if query.error.is_some() {
        if let (Some(cs), Some(qs)) = (cookie_state, query_state)
            && ct_eq(cs.as_bytes(), qs.as_bytes())
        {
            let _ = consume_state(&a.pool, &hash_state(qs), provider).await;
        }
        return Err(bad("OAuth 인증이 취소되었거나 거부되었습니다."));
    }

    let cookie_state = cookie_state.ok_or_else(|| bad("OAuth 상태 쿠키가 없습니다."))?;
    let query_state = query_state.ok_or_else(|| bad("OAuth 상태 값이 누락되었습니다."))?;

    if !ct_eq(cookie_state.as_bytes(), query_state.as_bytes()) {
        return Err(forbidden());
    }

    let code = query
        .code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_CODE_LEN && !s.chars().any(char::is_control))
        .ok_or_else(|| bad("OAuth 인증 코드가 유효하지 않습니다."))?;

    let consumed = consume_state(&a.pool, &hash_state(query_state), provider)
        .await?
        .ok_or_else(|| bad("OAuth 인증 요청이 만료되었거나 이미 사용되었습니다."))?;

    let profile = match provider {
        Provider::Google => exchange_google(&config, creds, code, &consumed.pkce_verifier).await?,
        Provider::Github => exchange_github(&config, creds, code, &consumed.pkce_verifier).await?,
    };

    if consumed.invite_hash.is_some() {
        crate::modules::central::require_local_signup(&a.pool).await?;
    } else {
        crate::modules::central::require_local_login(&a.pool).await?;
    }

    let mut tx = a.pool.begin().await?;
    let existing_user_id: Option<Uuid> =
        sqlx::query_scalar("SELECT app.oauth_lookup_identity($1, $2)")
            .bind(provider.as_str())
            .bind(&profile.subject)
            .fetch_one(&mut *tx)
            .await?;

    let session_response = match existing_user_id {
        Some(user_id) => {
            if consumed.invite_hash.is_some() {
                return Err(conflict(
                    "이미 가입된 OAuth 계정입니다. 일반 로그인을 이용해 주세요.",
                ));
            }
            login_existing_user(tx, user_id, &profile).await?
        }
        None => {
            let invite_hash = consumed.invite_hash.as_deref().ok_or_else(|| {
                bad("등록된 OAuth 계정이 없습니다. 초대 코드를 사용해 가입해 주세요.")
            })?;
            signup_with_invite(
                tx,
                &profile,
                invite_hash,
                consumed.desired_username.as_deref(),
                consumed.desired_display_name.as_deref(),
            )
            .await?
        }
    };

    build_callback_redirect(session_response, config.is_secure_origin())
}

async fn consume_state(
    pool: &PgPool,
    hashed_state: &[u8],
    provider: Provider,
) -> Result<Option<ConsumedState>, Error> {
    let row = sqlx::query(
        "SELECT pkce_verifier, invite_hash, desired_username, desired_display_name \
         FROM app.oauth_consume_state($1, $2)",
    )
    .bind(hashed_state)
    .bind(provider.as_str())
    .fetch_optional(pool)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };

    Ok(Some(ConsumedState {
        pkce_verifier: row.try_get("pkce_verifier")?,
        invite_hash: row.try_get("invite_hash")?,
        desired_username: row.try_get("desired_username")?,
        desired_display_name: row.try_get("desired_display_name")?,
    }))
}

pub(super) fn validate_start_input(input: StartInput) -> Result<ValidatedStart, Error> {
    let invite = normalize_optional_str(input.invite);
    let raw_username = normalize_optional_str(input.username);
    let raw_display_name = normalize_optional_str(input.display_name);

    let Some(invite_code) = invite else {
        if raw_username.is_some() || raw_display_name.is_some() {
            return Err(bad("초대 코드를 입력해야 새 계정을 만들 수 있습니다."));
        }
        return Ok(ValidatedStart {
            invite_hash: None,
            desired_username: None,
            desired_display_name: None,
        });
    };

    if invite_code.len() > MAX_INVITE_LEN || invite_code.chars().any(char::is_control) {
        return Err(bad("초대 코드 형식이 올바르지 않습니다."));
    }

    let desired_username = match raw_username {
        Some(u) => Some(validate_username(&u)?),
        None => None,
    };

    let desired_display_name = match raw_display_name {
        Some(name) => Some(validate_display_name(&name)?),
        None => None,
    };

    Ok(ValidatedStart {
        invite_hash: Some(digest(&invite_code)),
        desired_username,
        desired_display_name,
    })
}
