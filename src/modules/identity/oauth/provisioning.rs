use axum::response::Response;
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::platform::{Error, bad, conflict, forbidden};

use super::config::DEFAULT_WORKSPACE_NAME;
use super::providers::VerifiedProfile;
use super::security::generate_random_suffix;

pub(super) async fn login_existing_user(
    mut tx: Transaction<'static, Postgres>,
    user_id: Uuid,
    profile: &VerifiedProfile,
) -> Result<Response, Error> {
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user_id.to_string())
        .execute(&mut *tx)
        .await?;

    let account_row = sqlx::query(
        "SELECT state, app.current_user_id() AS active_uid FROM app.users WHERE id = $1",
    )
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(row) = account_row else {
        return Err(forbidden());
    };
    let state: String = row.try_get("state")?;
    let active_uid: Option<Uuid> = row.try_get("active_uid")?;
    if state != "active" || active_uid != Some(user_id) {
        return Err(forbidden());
    }

    sqlx::query(
        "UPDATE app.oauth_identities \
         SET email = $1, last_login_at = now() \
         WHERE user_id = $2 AND provider = $3 AND provider_subject = $4",
    )
    .bind(&profile.email)
    .bind(user_id)
    .bind(profile.provider.as_str())
    .bind(&profile.subject)
    .execute(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $1)")
        .bind(user_id)
        .bind("oauth.login")
        .execute(&mut *tx)
        .await?;

    crate::modules::identity::session::create(tx, user_id).await
}

pub(super) async fn signup_with_invite(
    mut tx: Transaction<'static, Postgres>,
    profile: &VerifiedProfile,
    invite_hash: &[u8],
    desired_username: Option<&str>,
    desired_display_name: Option<&str>,
) -> Result<Response, Error> {
    let email_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.users WHERE lower(email) = lower($1))",
    )
    .bind(&profile.email)
    .fetch_one(&mut *tx)
    .await?;

    if email_exists {
        return Err(conflict(
            "이미 등록된 이메일 주소입니다. 기존 계정으로 로그인해 주세요.",
        ));
    }

    let user_id: Uuid =
        match sqlx::query_scalar("INSERT INTO app.users (email) VALUES ($1) RETURNING id")
            .bind(&profile.email)
            .fetch_one(&mut *tx)
            .await
        {
            Ok(id) => id,
            Err(err) if is_unique_violation(&err) => {
                return Err(conflict(
                    "이미 등록된 이메일 주소입니다. 기존 계정으로 로그인해 주세요.",
                ));
            }
            Err(err) => return Err(err.into()),
        };

    let claimed: bool = sqlx::query_scalar("SELECT app.claim_invite($1, $2)")
        .bind(invite_hash)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;

    if !claimed {
        return Err(bad("유효하지 않거나 이미 사용된 초대 코드입니다."));
    }

    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user_id.to_string())
        .execute(&mut *tx)
        .await?;

    insert_user_profile(
        &mut tx,
        user_id,
        desired_username,
        desired_display_name,
        profile,
    )
    .await?;

    sqlx::query("INSERT INTO app.user_storage_quotas (user_id) VALUES ($1)")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

    sqlx::query("INSERT INTO app.user_workspaces (owner_user_id, name) VALUES ($1, $2)")
        .bind(user_id)
        .bind(DEFAULT_WORKSPACE_NAME)
        .execute(&mut *tx)
        .await?;

    sqlx::query("INSERT INTO app.vaults (owner_user_id) VALUES ($1)")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

    match sqlx::query(
        "INSERT INTO app.oauth_identities \
         (user_id, provider, provider_subject, email, email_verified) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(user_id)
    .bind(profile.provider.as_str())
    .bind(&profile.subject)
    .bind(&profile.email)
    .execute(&mut *tx)
    .await
    {
        Ok(_) => {}
        Err(err) if is_unique_violation(&err) => {
            return Err(conflict("이미 연결된 OAuth 계정입니다."));
        }
        Err(err) => return Err(err.into()),
    }

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $1)")
        .bind(user_id)
        .bind("oauth.signup")
        .execute(&mut *tx)
        .await?;

    crate::modules::identity::session::create(tx, user_id).await
}

async fn insert_user_profile(
    tx: &mut Transaction<'static, Postgres>,
    user_id: Uuid,
    desired_username: Option<&str>,
    desired_display_name: Option<&str>,
    profile: &VerifiedProfile,
) -> Result<String, Error> {
    if let Some(username) = desired_username {
        let display_name = derive_display_name(desired_display_name, profile, username);
        match sqlx::query(
            "INSERT INTO app.user_profiles (user_id, username, display_name) VALUES ($1, $2, $3)",
        )
        .bind(user_id)
        .bind(username)
        .bind(&display_name)
        .execute(&mut **tx)
        .await
        {
            Ok(_) => return Ok(username.to_string()),
            Err(err) if is_unique_violation(&err) => {
                return Err(conflict("이미 사용 중인 사용자 이름입니다."));
            }
            Err(err) => return Err(err.into()),
        }
    }

    let base = derive_username_base(profile);
    for attempt in 0..6 {
        let candidate = if attempt == 0 {
            base.clone()
        } else {
            let suffix = generate_random_suffix(5)?;
            let max_prefix = 32 - 1 - suffix.len();
            let prefix: String = base.chars().take(max_prefix).collect();
            let prefix = prefix.trim_end_matches(|c| c == '_' || c == '-');
            if prefix.is_empty() {
                format!("user_{suffix}")
            } else {
                format!("{prefix}_{suffix}")
            }
        };
        let display_name = derive_display_name(desired_display_name, profile, &candidate);

        sqlx::query("SAVEPOINT sp_oauth_profile")
            .execute(&mut **tx)
            .await?;

        match sqlx::query(
            "INSERT INTO app.user_profiles (user_id, username, display_name) VALUES ($1, $2, $3)",
        )
        .bind(user_id)
        .bind(&candidate)
        .bind(&display_name)
        .execute(&mut **tx)
        .await
        {
            Ok(_) => {
                sqlx::query("RELEASE SAVEPOINT sp_oauth_profile")
                    .execute(&mut **tx)
                    .await?;
                return Ok(candidate);
            }
            Err(err) if is_unique_violation(&err) => {
                sqlx::query("ROLLBACK TO SAVEPOINT sp_oauth_profile")
                    .execute(&mut **tx)
                    .await?;
                sqlx::query("RELEASE SAVEPOINT sp_oauth_profile")
                    .execute(&mut **tx)
                    .await?;
            }
            Err(err) => return Err(err.into()),
        }
    }

    Err(conflict(
        "사용 가능한 사용자 이름을 자동 생성하지 못했습니다. 사용자 이름을 직접 입력해 주세요.",
    ))
}

pub(super) fn derive_username_base(profile: &VerifiedProfile) -> String {
    let seed = profile
        .login_hint
        .as_deref()
        .or_else(|| profile.email.split('@').next())
        .unwrap_or("user");

    let mut cleaned = String::with_capacity(24);
    let mut last_sep = false;
    for ch in seed.chars() {
        if cleaned.len() >= 24 {
            break;
        }
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
            cleaned.push(lower);
            last_sep = false;
        } else if (lower == '_' || lower == '-' || lower == '.') && !cleaned.is_empty() && !last_sep
        {
            cleaned.push('_');
            last_sep = true;
        }
    }

    let trimmed = cleaned.trim_matches(|c| c == '_' || c == '-').to_string();
    if trimmed.len() >= 3 {
        trimmed
    } else if trimmed.is_empty() {
        "user".to_string()
    } else {
        format!("u_{trimmed}")
    }
}

fn derive_display_name(
    desired_display_name: Option<&str>,
    profile: &VerifiedProfile,
    fallback_username: &str,
) -> String {
    if let Some(name) = desired_display_name
        && !name.trim().is_empty()
    {
        return name.trim().to_string();
    }
    if let Some(name) = profile.name.as_deref()
        && !name.trim().is_empty()
    {
        return name.trim().to_string();
    }
    fallback_username.to_string()
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    match err {
        sqlx::Error::Database(db_err) => db_err.code().as_deref() == Some("23505"),
        _ => false,
    }
}
