use std::fmt;
use std::time::Duration;

use crate::platform::{Error, bad};

use super::security::validate_origin;

pub(super) const DEV_OAUTH_ORIGIN: &str = "http://127.0.0.1:39743";
pub(super) const STATE_COOKIE_NAME: &str = "synalogue_oauth_state";
pub(super) const STATE_COOKIE_PATH: &str = "/api/v1/oauth";
pub(super) const STATE_TTL_SECONDS: i32 = 600;
pub(super) const RANDOM_TOKEN_BYTES: usize = 32;
pub(super) const MAX_INVITE_LEN: usize = 256;
pub(super) const MAX_CODE_LEN: usize = 2048;
pub(super) const MAX_STATE_LEN: usize = 256;
pub(super) const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
pub(super) const DEFAULT_WORKSPACE_NAME: &str = "개인 워크스페이스";
pub(super) const OAUTH_USER_AGENT: &str = "SynaLogue-OAuth/1.0";

pub(super) const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub(super) const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub(super) const GOOGLE_USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";

pub(super) const GITHUB_AUTH_URL: &str = "https://github.com/login/oauth/authorize";
pub(super) const GITHUB_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
pub(super) const GITHUB_USER_URL: &str = "https://api.github.com/user";
pub(super) const GITHUB_EMAILS_URL: &str = "https://api.github.com/user/emails";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Provider {
    Google,
    Github,
}

impl Provider {
    pub(super) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "google" => Some(Self::Google),
            "github" => Some(Self::Github),
            _ => None,
        }
    }

    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Github => "github",
        }
    }
}

#[derive(Clone)]
pub(super) struct ProviderCredentials {
    pub(super) client_id: String,
    pub(super) client_secret: String,
}

impl fmt::Debug for ProviderCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderCredentials")
            .field("client_id", &self.client_id)
            .field("client_secret", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug)]
pub(super) struct OAuthConfig {
    pub(super) origin: String,
    pub(super) google: Option<ProviderCredentials>,
    pub(super) github: Option<ProviderCredentials>,
}

impl OAuthConfig {
    pub(super) fn from_env() -> Option<Self> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    pub(super) fn from_lookup<F>(lookup: F) -> Option<Self>
    where
        F: Fn(&str) -> Option<String>,
    {
        let raw_origin = lookup("OAUTH_ORIGIN")?;
        let origin = validate_origin(&raw_origin).ok()?;

        let google = load_credentials(lookup("GOOGLE_CLIENT_ID"), lookup("GOOGLE_CLIENT_SECRET"));
        let github = load_credentials(lookup("GITHUB_CLIENT_ID"), lookup("GITHUB_CLIENT_SECRET"));

        Some(Self {
            origin,
            google,
            github,
        })
    }

    pub(super) fn enabled_providers(&self) -> Vec<&'static str> {
        let mut enabled = Vec::with_capacity(2);
        if self.google.is_some() {
            enabled.push(Provider::Google.as_str());
        }
        if self.github.is_some() {
            enabled.push(Provider::Github.as_str());
        }
        enabled
    }

    pub(super) fn credentials(&self, provider: Provider) -> Option<&ProviderCredentials> {
        match provider {
            Provider::Google => self.google.as_ref(),
            Provider::Github => self.github.as_ref(),
        }
    }

    pub(super) fn redirect_uri(&self, provider: Provider) -> String {
        format!(
            "{}/api/v1/oauth/{}/callback",
            self.origin,
            provider.as_str()
        )
    }

    pub(super) fn is_secure_origin(&self) -> bool {
        self.origin.starts_with("https://")
    }
}

fn load_credentials(
    client_id: Option<String>,
    client_secret: Option<String>,
) -> Option<ProviderCredentials> {
    let client_id = client_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    let client_secret = client_secret
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    if client_id.chars().any(char::is_control) || client_secret.chars().any(char::is_control) {
        return None;
    }
    Some(ProviderCredentials {
        client_id,
        client_secret,
    })
}

pub(super) fn load_active_config(provider: Provider) -> Result<OAuthConfig, Error> {
    let config =
        OAuthConfig::from_env().ok_or_else(|| bad("OAuth 기능이 설정되어 있지 않습니다."))?;
    if config.credentials(provider).is_none() {
        return Err(bad("해당 OAuth 제공자가 활성화되어 있지 않습니다."));
    }
    Ok(config)
}
