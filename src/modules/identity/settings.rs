use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, Tx, auth, bad, missing};

const ALLOWED_AVATAR_COLORS: &[&str] = &["blue", "indigo", "emerald", "amber", "rose", "slate"];
const ALLOWED_THEMES: &[&str] = &["light", "dark", "system"];
const ALLOWED_DENSITIES: &[&str] = &["compact", "comfortable"];

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/me/settings", get(get_settings))
        .route("/me/profile", patch(update_profile))
        .route("/me/preferences", patch(update_preferences))
        .route("/me/sessions", get(list_sessions))
        .route("/me/sessions/revoke-others", post(revoke_other_sessions))
        .route("/me/sessions/{sid}", delete(revoke_session))
}

#[derive(Deserialize)]
struct UpdateProfileIn {
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    bio: Option<String>,
    #[serde(default)]
    avatar_color: Option<String>,
}

#[derive(Deserialize)]
struct UpdatePreferencesIn {
    #[serde(default)]
    theme: Option<String>,
    #[serde(default)]
    density: Option<String>,
    #[serde(default)]
    sidebar_collapsed: Option<bool>,
    #[serde(default)]
    default_channels: Option<Map<String, Value>>,
    #[serde(default)]
    notify_mentions: Option<bool>,
    #[serde(default)]
    notify_handoffs: Option<bool>,
}

async fn current_session_id(tx: &mut Tx) -> Result<Option<Uuid>, Error> {
    let sid: Option<Uuid> =
        sqlx::query_scalar("SELECT nullif(current_setting('app.session_id', true), '')::uuid")
            .fetch_one(&mut **tx)
            .await?;
    Ok(sid)
}

pub(crate) async fn load_preferences_json(tx: &mut Tx, uid: Uuid) -> Result<Value, Error> {
    let row: Option<(String, String, bool, Value, bool, bool)> = sqlx::query_as(
        "SELECT theme, density, sidebar_collapsed, default_channels, notify_mentions, notify_handoffs
         FROM app.user_preferences
         WHERE user_id = $1",
    )
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?;

    let (theme, density, sidebar_collapsed, default_channels, notify_mentions, notify_handoffs) =
        row.unwrap_or_else(|| {
            (
                "light".to_string(),
                "comfortable".to_string(),
                false,
                json!({}),
                true,
                true,
            )
        });

    Ok(json!({
        "theme": theme,
        "density": density,
        "sidebar_collapsed": sidebar_collapsed,
        "default_channels": default_channels,
        "notify_mentions": notify_mentions,
        "notify_handoffs": notify_handoffs,
    }))
}

async fn load_sessions_json(tx: &mut Tx, uid: Uuid, cur_sid: Option<Uuid>) -> Result<Value, Error> {
    let sessions: Value = sqlx::query_scalar(
        "SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', s.id,
               'client_label', s.client_label,
               'created_at', s.created_at,
               'expires_at', s.expires_at,
               'current', (s.id = $2)
             )
             ORDER BY (s.id = $2) DESC, s.created_at DESC
           ),
           '[]'::jsonb
         )
         FROM app.auth_sessions s
         WHERE s.user_id = $1 AND s.expires_at > now()",
    )
    .bind(uid)
    .bind(cur_sid)
    .fetch_one(&mut **tx)
    .await?;
    Ok(sessions)
}

async fn get_settings(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let cur_sid = current_session_id(&mut tx).await?;
    let profile: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object(
           'id', u.id,
           'email', u.email,
           'username', p.username,
           'display_name', p.display_name,
           'bio', p.bio,
           'avatar_color', p.avatar_color,
           'operator', p.operator,
           'quota', q.quota_bytes,
           'used', q.used_bytes
         )
         FROM app.users u
         JOIN app.user_profiles p ON p.user_id = u.id
         JOIN app.user_storage_quotas q ON q.user_id = u.id
         WHERE u.id = $1",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    let preferences = load_preferences_json(&mut tx, uid).await?;
    let sessions = load_sessions_json(&mut tx, uid, cur_sid).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "profile": profile,
        "preferences": preferences,
        "sessions": sessions,
    })))
}

async fn update_profile(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<UpdateProfileIn>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let (cur_name, cur_bio, cur_color): (String, String, String) = sqlx::query_as(
        "SELECT display_name, bio, avatar_color FROM app.user_profiles WHERE user_id = $1 FOR UPDATE",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    let next_name = match x.display_name {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 60 {
                return Err(bad("표시 이름은 1~60자여야 합니다."));
            }
            trimmed.to_string()
        }
        None => cur_name,
    };

    let next_bio = match x.bio {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.chars().count() > 280 {
                return Err(bad("자기소개는 280자 이하이어야 합니다."));
            }
            trimmed.to_string()
        }
        None => cur_bio,
    };

    let next_color = match x.avatar_color {
        Some(raw) => {
            let c = raw.trim();
            if !ALLOWED_AVATAR_COLORS.contains(&c) {
                return Err(bad("허용되지 않은 아바타 색상입니다."));
            }
            c.to_string()
        }
        None => cur_color,
    };

    sqlx::query(
        "UPDATE app.user_profiles
            SET display_name = $2, bio = $3, avatar_color = $4
          WHERE user_id = $1",
    )
    .bind(uid)
    .bind(&next_name)
    .bind(&next_bio)
    .bind(&next_color)
    .execute(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("account.profile.update")
        .bind(uid)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "display_name": next_name,
        "bio": next_bio,
        "avatar_color": next_color,
    })))
}

async fn update_preferences(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<UpdatePreferencesIn>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    // Ensure row exists and lock it
    sqlx::query(
        "INSERT INTO app.user_preferences (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
    )
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    let (
        cur_theme,
        cur_density,
        cur_sidebar,
        cur_defaults_val,
        cur_mentions,
        cur_handoffs,
    ): (String, String, bool, Value, bool, bool) = sqlx::query_as(
        "SELECT theme, density, sidebar_collapsed, default_channels, notify_mentions, notify_handoffs
         FROM app.user_preferences
         WHERE user_id = $1
         FOR UPDATE",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    let next_theme = match x.theme {
        Some(t) => {
            if !ALLOWED_THEMES.contains(&t.as_str()) {
                return Err(bad("허용되지 않은 테마 설정입니다."));
            }
            t
        }
        None => cur_theme,
    };

    let next_density = match x.density {
        Some(d) => {
            if !ALLOWED_DENSITIES.contains(&d.as_str()) {
                return Err(bad("허용되지 않은 화면 밀도 설정입니다."));
            }
            d
        }
        None => cur_density,
    };

    let next_sidebar = x.sidebar_collapsed.unwrap_or(cur_sidebar);
    let next_mentions = x.notify_mentions.unwrap_or(cur_mentions);
    let next_handoffs = x.notify_handoffs.unwrap_or(cur_handoffs);

    let mut defaults_map = cur_defaults_val.as_object().cloned().unwrap_or_default();
    if let Some(patch_map) = x.default_channels {
        if defaults_map.len() + patch_map.len() > 200 {
            return Err(bad("기본 채널 설정 개수가 허용 한도를 초과했습니다."));
        }
        for (sid_str, cid_val) in patch_map {
            if Uuid::parse_str(&sid_str).is_err() {
                return Err(bad("기본 채널의 서버 ID 형식이 올바르지 않습니다."));
            }
            match cid_val {
                Value::Null => {
                    defaults_map.remove(&sid_str);
                }
                Value::String(s) if s.trim().is_empty() => {
                    defaults_map.remove(&sid_str);
                }
                Value::String(s) => {
                    if Uuid::parse_str(s.trim()).is_err() {
                        return Err(bad("기본 채널 ID 형식이 올바르지 않습니다."));
                    }
                    defaults_map.insert(sid_str, Value::String(s.trim().to_string()));
                }
                _ => return Err(bad("기본 채널 값이 올바르지 않습니다.")),
            }
        }
    }
    let next_defaults = Value::Object(defaults_map);

    sqlx::query(
        "UPDATE app.user_preferences
            SET theme = $2,
                density = $3,
                sidebar_collapsed = $4,
                default_channels = $5,
                notify_mentions = $6,
                notify_handoffs = $7,
                updated_at = now()
          WHERE user_id = $1",
    )
    .bind(uid)
    .bind(&next_theme)
    .bind(&next_density)
    .bind(next_sidebar)
    .bind(&next_defaults)
    .bind(next_mentions)
    .bind(next_handoffs)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "theme": next_theme,
        "density": next_density,
        "sidebar_collapsed": next_sidebar,
        "default_channels": next_defaults,
        "notify_mentions": next_mentions,
        "notify_handoffs": next_handoffs,
    })))
}

async fn list_sessions(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let cur_sid = current_session_id(&mut tx).await?;
    let sessions = load_sessions_json(&mut tx, uid, cur_sid).await?;
    tx.commit().await?;
    Ok(Json(sessions))
}

async fn revoke_session(
    State(a): State<App>,
    h: HeaderMap,
    Path(target_sid): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let cur_sid = current_session_id(&mut tx).await?;
    if cur_sid == Some(target_sid) {
        return Err(bad("현재 사용 중인 세션은 로그아웃으로 종료해 주세요."));
    }
    let deleted: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM app.auth_sessions WHERE id = $1 AND user_id = $2 RETURNING id",
    )
    .bind(target_sid)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;
    if deleted.is_none() {
        return Err(missing());
    }
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("account.session.revoke")
        .bind(target_sid)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "revoked": target_sid })))
}

async fn revoke_other_sessions(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let cur_sid = current_session_id(&mut tx).await?;
    let res = sqlx::query("DELETE FROM app.auth_sessions WHERE user_id = $1 AND id <> $2")
        .bind(uid)
        .bind(cur_sid.unwrap_or_else(Uuid::nil))
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("account.sessions.revoke_others")
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "revoked_count": res.rows_affected() })))
}
