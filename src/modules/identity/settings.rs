use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, Tx, auth, bad, missing};

const ALLOWED_AVATAR_COLORS: &[&str] = &["blue", "indigo", "emerald", "amber", "rose", "slate"];
const ALLOWED_THEMES: &[&str] = &["light", "dark", "system"];
const ALLOWED_DENSITIES: &[&str] = &["compact", "comfortable"];
const ALLOWED_START_PAGES: &[&str] = &["홈", "문서", "정리", "서버", "대화", "알림함"];
const ALLOWED_FONT_SCALES: &[&str] = &["small", "normal", "large"];
const ALLOWED_EDITOR_MODES: &[&str] = &["live", "source", "split"];
const ALLOWED_EDITOR_FONTS: &[&str] = &["sans", "serif", "mono"];
const ALLOWED_LINE_WIDTHS: &[&str] = &["narrow", "normal", "wide"];
const ALLOWED_TAB_SIZES: &[i16] = &[2, 4];
const ALLOWED_AUTO_SAVE_SECS: &[i16] = &[3, 5, 10, 30];
const ALLOWED_TIMELINE_WEEKS: &[i16] = &[2, 6];

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/me/settings", get(get_settings))
        .route("/me/profile", patch(update_profile))
        .route(
            "/me/avatar",
            post(super::avatar::upload_avatar).delete(super::avatar::delete_avatar),
        )
        .route("/users/{uid}/avatar", get(super::avatar::get_avatar))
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
    #[serde(default)]
    start_page: Option<String>,
    #[serde(default)]
    font_scale: Option<String>,
    #[serde(default)]
    editor_mode: Option<String>,
    #[serde(default)]
    editor_font: Option<String>,
    #[serde(default)]
    editor_line_width: Option<String>,
    #[serde(default)]
    editor_tab_size: Option<i16>,
    #[serde(default)]
    editor_auto_save_sec: Option<i16>,
    #[serde(default)]
    notify_replies: Option<bool>,
    #[serde(default)]
    notify_sound: Option<bool>,
    #[serde(default)]
    dnd_enabled: Option<bool>,
    #[serde(default)]
    timeline_default_weeks: Option<i16>,
    #[serde(default)]
    default_daily_hours: Option<f64>,
}

async fn current_session_id(tx: &mut Tx) -> Result<Option<Uuid>, Error> {
    let sid: Option<Uuid> =
        sqlx::query_scalar("SELECT nullif(current_setting('app.session_id', true), '')::uuid")
            .fetch_one(&mut **tx)
            .await?;
    Ok(sid)
}

pub(crate) async fn load_preferences_json(tx: &mut Tx, uid: Uuid) -> Result<Value, Error> {
    let row = sqlx::query(
        "SELECT theme, density, sidebar_collapsed, default_channels,
                notify_mentions, notify_handoffs,
                start_page, font_scale, editor_mode, editor_font, editor_line_width,
                editor_tab_size, editor_auto_save_sec,
                notify_replies, notify_sound, dnd_enabled,
                timeline_default_weeks, default_daily_hours::float8 AS default_daily_hours
         FROM app.user_preferences
         WHERE user_id = $1",
    )
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some(r) = row {
        Ok(json!({
            "theme": r.try_get::<String, _>("theme")?,
            "density": r.try_get::<String, _>("density")?,
            "sidebar_collapsed": r.try_get::<bool, _>("sidebar_collapsed")?,
            "default_channels": r.try_get::<Value, _>("default_channels")?,
            "notify_mentions": r.try_get::<bool, _>("notify_mentions")?,
            "notify_handoffs": r.try_get::<bool, _>("notify_handoffs")?,
            "start_page": r.try_get::<String, _>("start_page")?,
            "font_scale": r.try_get::<String, _>("font_scale")?,
            "editor_mode": r.try_get::<String, _>("editor_mode")?,
            "editor_font": r.try_get::<String, _>("editor_font")?,
            "editor_line_width": r.try_get::<String, _>("editor_line_width")?,
            "editor_tab_size": r.try_get::<i16, _>("editor_tab_size")?,
            "editor_auto_save_sec": r.try_get::<i16, _>("editor_auto_save_sec")?,
            "notify_replies": r.try_get::<bool, _>("notify_replies")?,
            "notify_sound": r.try_get::<bool, _>("notify_sound")?,
            "dnd_enabled": r.try_get::<bool, _>("dnd_enabled")?,
            "timeline_default_weeks": r.try_get::<i16, _>("timeline_default_weeks")?,
            "default_daily_hours": r.try_get::<f64, _>("default_daily_hours")?,
        }))
    } else {
        Ok(json!({
            "theme": "light",
            "density": "comfortable",
            "sidebar_collapsed": false,
            "default_channels": {},
            "notify_mentions": true,
            "notify_handoffs": true,
            "start_page": "홈",
            "font_scale": "normal",
            "editor_mode": "live",
            "editor_font": "sans",
            "editor_line_width": "normal",
            "editor_tab_size": 2,
            "editor_auto_save_sec": 5,
            "notify_replies": true,
            "notify_sound": false,
            "dnd_enabled": false,
            "timeline_default_weeks": 6,
            "default_daily_hours": 8.0,
        }))
    }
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
           'avatar_url', CASE WHEN av.sha256 IS NOT NULL THEN '/api/v1/users/' || u.id::text || '/avatar?v=' || left(av.sha256, 12) ELSE NULL END,
           'operator', p.operator,
           'quota', q.quota_bytes,
           'used', q.used_bytes
         )
         FROM app.users u
         JOIN app.user_profiles p ON p.user_id = u.id
         JOIN app.user_storage_quotas q ON q.user_id = u.id
         LEFT JOIN app.user_avatars av ON av.user_id = u.id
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

    sqlx::query(
        "INSERT INTO app.user_preferences (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
    )
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    let cur = sqlx::query(
        "SELECT theme, density, sidebar_collapsed, default_channels,
                notify_mentions, notify_handoffs,
                start_page, font_scale, editor_mode, editor_font, editor_line_width,
                editor_tab_size, editor_auto_save_sec,
                notify_replies, notify_sound, dnd_enabled,
                timeline_default_weeks, default_daily_hours::float8 AS default_daily_hours
         FROM app.user_preferences
         WHERE user_id = $1
         FOR UPDATE",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    let pick_str = |opt: Option<String>,
                    col: &str,
                    allowed: &[&str],
                    msg: &'static str|
     -> Result<String, Error> {
        match opt {
            Some(v) => {
                if !allowed.contains(&v.as_str()) {
                    return Err(bad(msg));
                }
                Ok(v)
            }
            None => Ok(cur.try_get::<String, _>(col)?),
        }
    };

    let pick_i16 =
        |opt: Option<i16>, col: &str, allowed: &[i16], msg: &'static str| -> Result<i16, Error> {
            match opt {
                Some(v) => {
                    if !allowed.contains(&v) {
                        return Err(bad(msg));
                    }
                    Ok(v)
                }
                None => Ok(cur.try_get::<i16, _>(col)?),
            }
        };

    let next_theme = pick_str(
        x.theme,
        "theme",
        ALLOWED_THEMES,
        "허용되지 않은 테마 설정입니다.",
    )?;
    let next_density = pick_str(
        x.density,
        "density",
        ALLOWED_DENSITIES,
        "허용되지 않은 화면 밀도 설정입니다.",
    )?;
    let next_start_page = pick_str(
        x.start_page,
        "start_page",
        ALLOWED_START_PAGES,
        "허용되지 않은 시작 화면 설정입니다.",
    )?;
    let next_font_scale = pick_str(
        x.font_scale,
        "font_scale",
        ALLOWED_FONT_SCALES,
        "허용되지 않은 글꼴 크기 설정입니다.",
    )?;
    let next_editor_mode = pick_str(
        x.editor_mode,
        "editor_mode",
        ALLOWED_EDITOR_MODES,
        "허용되지 않은 편집기 모드입니다.",
    )?;
    let next_editor_font = pick_str(
        x.editor_font,
        "editor_font",
        ALLOWED_EDITOR_FONTS,
        "허용되지 않은 편집기 글꼴입니다.",
    )?;
    let next_line_width = pick_str(
        x.editor_line_width,
        "editor_line_width",
        ALLOWED_LINE_WIDTHS,
        "허용되지 않은 문서 본문 폭 설정입니다.",
    )?;
    let next_tab_size = pick_i16(
        x.editor_tab_size,
        "editor_tab_size",
        ALLOWED_TAB_SIZES,
        "들여쓰기 크기는 2 또는 4칸이어야 합니다.",
    )?;
    let next_auto_save = pick_i16(
        x.editor_auto_save_sec,
        "editor_auto_save_sec",
        ALLOWED_AUTO_SAVE_SECS,
        "자동 저장 간격은 3, 5, 10, 30초 중 하나여야 합니다.",
    )?;
    let next_timeline_weeks = pick_i16(
        x.timeline_default_weeks,
        "timeline_default_weeks",
        ALLOWED_TIMELINE_WEEKS,
        "타임라인 기본 기간은 2주 또는 6주여야 합니다.",
    )?;

    let next_daily_hours = match x.default_daily_hours {
        Some(h_val) => {
            if !h_val.is_finite() || !(0.5..=24.0).contains(&h_val) {
                return Err(bad("일일 기본 근무시간은 0.5~24시간 사이여야 합니다."));
            }
            (h_val * 2.0).round() / 2.0
        }
        None => cur.try_get::<f64, _>("default_daily_hours")?,
    };

    let next_sidebar = x
        .sidebar_collapsed
        .unwrap_or(cur.try_get::<bool, _>("sidebar_collapsed")?);
    let next_mentions = x
        .notify_mentions
        .unwrap_or(cur.try_get::<bool, _>("notify_mentions")?);
    let next_handoffs = x
        .notify_handoffs
        .unwrap_or(cur.try_get::<bool, _>("notify_handoffs")?);
    let next_replies = x
        .notify_replies
        .unwrap_or(cur.try_get::<bool, _>("notify_replies")?);
    let next_sound = x
        .notify_sound
        .unwrap_or(cur.try_get::<bool, _>("notify_sound")?);
    let next_dnd = x
        .dnd_enabled
        .unwrap_or(cur.try_get::<bool, _>("dnd_enabled")?);

    let cur_defaults_val: Value = cur.try_get("default_channels")?;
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
                start_page = $8,
                font_scale = $9,
                editor_mode = $10,
                editor_font = $11,
                editor_line_width = $12,
                editor_tab_size = $13,
                editor_auto_save_sec = $14,
                notify_replies = $15,
                notify_sound = $16,
                dnd_enabled = $17,
                timeline_default_weeks = $18,
                default_daily_hours = $19::float8::numeric(4,1),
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
    .bind(&next_start_page)
    .bind(&next_font_scale)
    .bind(&next_editor_mode)
    .bind(&next_editor_font)
    .bind(&next_line_width)
    .bind(next_tab_size)
    .bind(next_auto_save)
    .bind(next_replies)
    .bind(next_sound)
    .bind(next_dnd)
    .bind(next_timeline_weeks)
    .bind(next_daily_hours)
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
        "start_page": next_start_page,
        "font_scale": next_font_scale,
        "editor_mode": next_editor_mode,
        "editor_font": next_editor_font,
        "editor_line_width": next_line_width,
        "editor_tab_size": next_tab_size,
        "editor_auto_save_sec": next_auto_save,
        "notify_replies": next_replies,
        "notify_sound": next_sound,
        "dnd_enabled": next_dnd,
        "timeline_default_weeks": next_timeline_weeks,
        "default_daily_hours": next_daily_hours,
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
