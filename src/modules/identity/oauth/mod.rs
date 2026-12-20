use axum::Router;
use axum::routing::{get, post};

use crate::platform::App;

mod config;
mod flow;
mod providers;
mod provisioning;
mod security;

pub(crate) use security::validate_origin;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/oauth/providers", get(flow::list_providers))
        .route("/oauth/{provider}/start", post(flow::start_oauth))
        .route("/oauth/{provider}/callback", get(flow::callback_oauth))
}

#[cfg(test)]
mod tests {
    use super::config::{
        GITHUB_AUTH_URL, GOOGLE_AUTH_URL, OAuthConfig, Provider, STATE_COOKIE_NAME,
    };
    use super::flow::{StartInput, validate_start_input};
    use super::providers::{
        GitHubEmail, GitHubUser, GoogleUserInfo, VerifiedProfile, verify_github_profile,
        verify_google_userinfo,
    };
    use super::provisioning::derive_username_base;
    use super::security::{
        build_authorize_url, build_callback_redirect, build_clear_state_cookie, build_state_cookie,
        ct_eq, extract_cookie, generate_random_token, pkce_challenge, validate_origin,
        validate_username,
    };
    use crate::platform::digest;
    use axum::{
        Json,
        http::{HeaderMap, HeaderValue, StatusCode, header},
        response::IntoResponse,
    };
    use serde_json::json;
    use std::collections::HashMap;

    fn map_lookup<'a>(
        values: &'a HashMap<&'static str, &'static str>,
    ) -> impl Fn(&str) -> Option<String> + 'a {
        move |key| values.get(key).map(|v| (*v).to_string())
    }

    #[test]
    fn origin_validation_accepts_exact_dev_and_strict_https_only() {
        assert_eq!(
            validate_origin("http://127.0.0.1:39743").unwrap(),
            "http://127.0.0.1:39743"
        );
        assert_eq!(
            validate_origin("https://synalogue.example.com").unwrap(),
            "https://synalogue.example.com"
        );
        assert_eq!(
            validate_origin("https://app.synalogue.kr:8443").unwrap(),
            "https://app.synalogue.kr:8443"
        );

        let rejected = [
            "",
            "http://127.0.0.1:39743/",
            "http://127.0.0.1:39744",
            "http://localhost:39743",
            "http://synalogue.example.com",
            "https://synalogue.example.com/",
            "https://synalogue.example.com/api",
            "https://synalogue.example.com?next=1",
            "https://synalogue.example.com#frag",
            "https://user@synalogue.example.com",
            "https://synalogue.example.com:0",
            "https://synalogue.example.com:99999",
            " https://synalogue.example.com",
            "https://-bad.example.com",
        ];
        for bad_origin in rejected {
            assert!(
                validate_origin(bad_origin).is_err(),
                "expected origin to be rejected: {bad_origin}"
            );
        }
    }

    #[test]
    fn config_loading_enables_only_complete_providers_and_redacts_secrets() {
        let mut env = HashMap::new();
        assert!(OAuthConfig::from_lookup(map_lookup(&env)).is_none());

        env.insert("OAUTH_ORIGIN", "http://localhost:39743");
        env.insert("GOOGLE_CLIENT_ID", "gid");
        env.insert("GOOGLE_CLIENT_SECRET", "gsecret");
        assert!(OAuthConfig::from_lookup(map_lookup(&env)).is_none());

        env.insert("OAUTH_ORIGIN", "http://127.0.0.1:39743");
        env.insert("GITHUB_CLIENT_ID", "ghid");
        let cfg = OAuthConfig::from_lookup(map_lookup(&env)).expect("valid dev config");
        assert_eq!(cfg.enabled_providers(), vec!["google"]);
        assert!(!cfg.is_secure_origin());

        env.insert("GITHUB_CLIENT_SECRET", "ghsecret_super_private");
        let cfg = OAuthConfig::from_lookup(map_lookup(&env)).expect("both providers enabled");
        assert_eq!(cfg.enabled_providers(), vec!["google", "github"]);

        let debug_text = format!("{cfg:?}");
        assert!(!debug_text.contains("gsecret"));
        assert!(!debug_text.contains("ghsecret_super_private"));
        assert!(debug_text.contains("[REDACTED]"));
    }

    #[test]
    fn pkce_matches_rfc7636_test_vector_and_random_tokens_are_valid() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected_challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(pkce_challenge(verifier), expected_challenge);

        let t1 = generate_random_token().expect("token 1");
        let t2 = generate_random_token().expect("token 2");
        assert_eq!(t1.len(), 43);
        assert_eq!(t2.len(), 43);
        assert_ne!(t1, t2);
        assert!(
            t1.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        );
    }

    #[test]
    fn authorize_urls_use_fixed_origin_pkce_and_never_leak_secret() {
        let mut env = HashMap::new();
        env.insert("OAUTH_ORIGIN", "http://127.0.0.1:39743");
        env.insert("GOOGLE_CLIENT_ID", "google-client-1");
        env.insert("GOOGLE_CLIENT_SECRET", "google-secret-do-not-leak");
        env.insert("GITHUB_CLIENT_ID", "github-client-1");
        env.insert("GITHUB_CLIENT_SECRET", "github-secret-do-not-leak");
        let cfg = OAuthConfig::from_lookup(map_lookup(&env)).unwrap();

        let google_url =
            build_authorize_url(&cfg, Provider::Google, "state_abc", "challenge_xyz").unwrap();
        assert!(google_url.starts_with(GOOGLE_AUTH_URL));
        assert!(google_url.contains(
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A39743%2Fapi%2Fv1%2Foauth%2Fgoogle%2Fcallback"
        ));
        assert!(google_url.contains("code_challenge=challenge_xyz"));
        assert!(google_url.contains("code_challenge_method=S256"));
        assert!(google_url.contains("state=state_abc"));
        assert!(!google_url.contains("google-secret-do-not-leak"));

        let github_url =
            build_authorize_url(&cfg, Provider::Github, "state_def", "challenge_123").unwrap();
        assert!(github_url.starts_with(GITHUB_AUTH_URL));
        assert!(github_url.contains(
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A39743%2Fapi%2Fv1%2Foauth%2Fgithub%2Fcallback"
        ));
        assert!(github_url.contains("scope=read%3Auser%20user%3Aemail"));
        assert!(github_url.contains("code_challenge_method=S256"));
        assert!(!github_url.contains("github-secret-do-not-leak"));
    }

    #[test]
    fn cookie_generation_and_extraction_work_across_headers() {
        let dev_cookie = build_state_cookie("tok123", false);
        assert!(dev_cookie.contains("synalogue_oauth_state=tok123"));
        assert!(dev_cookie.contains("HttpOnly"));
        assert!(dev_cookie.contains("SameSite=Lax"));
        assert!(dev_cookie.contains("Path=/api/v1/oauth"));
        assert!(dev_cookie.contains("Max-Age=600"));
        assert!(!dev_cookie.contains("Secure"));

        let prod_cookie = build_state_cookie("tok123", true);
        assert!(prod_cookie.contains("; Secure"));

        let clear_cookie = build_clear_state_cookie(true);
        assert!(clear_cookie.contains("Max-Age=0"));
        assert!(clear_cookie.contains("; Secure"));

        let mut headers = HeaderMap::new();
        headers.append(header::COOKIE, HeaderValue::from_static("other=1; foo=bar"));
        headers.append(
            header::COOKIE,
            HeaderValue::from_static("synalogue_oauth_state=tok123; extra=2"),
        );
        assert_eq!(extract_cookie(&headers, STATE_COOKIE_NAME), Some("tok123"));
        assert_eq!(extract_cookie(&headers, "missing"), None);
    }

    #[test]
    fn constant_time_eq_compares_accurately() {
        assert!(ct_eq(b"same-token", b"same-token"));
        assert!(!ct_eq(b"same-token", b"same-tokeN"));
        assert!(!ct_eq(b"short", b"longer"));
        assert!(ct_eq(b"", b""));
    }

    #[test]
    fn google_userinfo_requires_verified_email_and_subject() {
        let ok = verify_google_userinfo(GoogleUserInfo {
            sub: "10987654321".to_string(),
            email: Some("Alice@Example.COM".to_string()),
            email_verified: Some(true),
            name: Some("Alice Kim".to_string()),
        })
        .expect("verified google user");
        assert_eq!(ok.provider, Provider::Google);
        assert_eq!(ok.subject, "10987654321");
        assert_eq!(ok.email, "alice@example.com");
        assert_eq!(ok.name.as_deref(), Some("Alice Kim"));

        assert!(
            verify_google_userinfo(GoogleUserInfo {
                sub: "10987654321".to_string(),
                email: Some("alice@example.com".to_string()),
                email_verified: Some(false),
                name: None,
            })
            .is_err()
        );

        assert!(
            verify_google_userinfo(GoogleUserInfo {
                sub: "10987654321".to_string(),
                email: Some("alice@example.com".to_string()),
                email_verified: None,
                name: None,
            })
            .is_err()
        );

        assert!(
            verify_google_userinfo(GoogleUserInfo {
                sub: "   ".to_string(),
                email: Some("alice@example.com".to_string()),
                email_verified: Some(true),
                name: None,
            })
            .is_err()
        );
    }

    #[test]
    fn github_profile_requires_verified_primary_email() {
        let user = GitHubUser {
            id: 424242,
            login: "Octo-Cat".to_string(),
            name: Some("Octo Cat".to_string()),
        };
        let emails = vec![
            GitHubEmail {
                email: "secondary@example.com".to_string(),
                primary: false,
                verified: true,
            },
            GitHubEmail {
                email: "Primary@Example.org".to_string(),
                primary: true,
                verified: true,
            },
        ];
        let verified = verify_github_profile(user, emails).expect("verified primary github email");
        assert_eq!(verified.provider, Provider::Github);
        assert_eq!(verified.subject, "424242");
        assert_eq!(verified.email, "primary@example.org");
        assert_eq!(verified.login_hint.as_deref(), Some("Octo-Cat"));

        let unverified_primary = vec![
            GitHubEmail {
                email: "secondary@example.com".to_string(),
                primary: false,
                verified: true,
            },
            GitHubEmail {
                email: "primary@example.org".to_string(),
                primary: true,
                verified: false,
            },
        ];
        assert!(
            verify_github_profile(
                GitHubUser {
                    id: 424242,
                    login: "octocat".to_string(),
                    name: None,
                },
                unverified_primary
            )
            .is_err()
        );

        assert!(
            verify_github_profile(
                GitHubUser {
                    id: 424242,
                    login: "octocat".to_string(),
                    name: None,
                },
                vec![]
            )
            .is_err()
        );
    }

    #[test]
    fn username_validation_and_derivation_enforce_constraints() {
        assert_eq!(validate_username("Alice_01").unwrap(), "alice_01");
        assert_eq!(validate_username("dev-user").unwrap(), "dev-user");
        assert!(validate_username("ab").is_err());
        assert!(validate_username("-leading").is_err());
        assert!(validate_username("trailing_").is_err());
        assert!(validate_username("bad name").is_err());
        assert!(validate_username("bad@char").is_err());

        let profile = VerifiedProfile {
            provider: Provider::Github,
            subject: "1".to_string(),
            email: "a@example.com".to_string(),
            name: None,
            login_hint: Some("First.Last--Dev!".to_string()),
        };
        let derived = derive_username_base(&profile);
        assert_eq!(derived, "first_last_dev");
        assert!(validate_username(&derived).is_ok());

        let short_profile = VerifiedProfile {
            provider: Provider::Google,
            subject: "2".to_string(),
            email: "a@example.com".to_string(),
            name: None,
            login_hint: None,
        };
        let derived_short = derive_username_base(&short_profile);
        assert_eq!(derived_short, "u_a");
        assert!(validate_username(&derived_short).is_ok());
    }

    #[test]
    fn start_input_rejects_profile_fields_without_invite_and_hashes_invite() {
        assert!(
            validate_start_input(StartInput {
                invite: None,
                username: Some("alice".to_string()),
                display_name: None,
            })
            .is_err()
        );

        let login = validate_start_input(StartInput {
            invite: Some("   ".to_string()),
            username: Some("".to_string()),
            display_name: None,
        })
        .expect("blank fields normalize to login");
        assert!(login.invite_hash.is_none());

        let signup = validate_start_input(StartInput {
            invite: Some("INVITE-SECRET-123".to_string()),
            username: Some("Alice_99".to_string()),
            display_name: Some("앨리스".to_string()),
        })
        .expect("valid invite signup");
        assert_eq!(signup.invite_hash, Some(digest("INVITE-SECRET-123")));
        assert_eq!(signup.desired_username.as_deref(), Some("alice_99"));
        assert_eq!(signup.desired_display_name.as_deref(), Some("앨리스"));
    }

    #[test]
    fn callback_redirect_preserves_session_cookies_and_clears_state_cookie() {
        let mut session_resp = (StatusCode::OK, Json(json!({ "ok": true }))).into_response();
        session_resp.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_static("synalogue_session=sess_tok; HttpOnly; Path=/"),
        );
        session_resp.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_static("synalogue_csrf=csrf_tok; Path=/"),
        );

        let redirect = build_callback_redirect(session_resp, false).expect("redirect response");
        assert_eq!(redirect.status(), StatusCode::SEE_OTHER);
        assert_eq!(
            redirect.headers().get(header::LOCATION).unwrap(),
            HeaderValue::from_static("/")
        );
        assert_eq!(
            redirect.headers().get(header::CACHE_CONTROL).unwrap(),
            HeaderValue::from_static("no-store")
        );
        assert_eq!(
            redirect.headers().get(header::PRAGMA).unwrap(),
            HeaderValue::from_static("no-cache")
        );

        let cookies: Vec<&str> = redirect
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert_eq!(cookies.len(), 3);
        assert!(
            cookies
                .iter()
                .any(|c| c.starts_with("synalogue_session=sess_tok"))
        );
        assert!(
            cookies
                .iter()
                .any(|c| c.starts_with("synalogue_csrf=csrf_tok"))
        );
        assert!(
            cookies
                .iter()
                .any(|c| { c.starts_with("synalogue_oauth_state=;") && c.contains("Max-Age=0") })
        );
    }
}
