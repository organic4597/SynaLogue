//! Ask the registry every five minutes, sooner again after a failure.

use std::time::Duration;

use argon2::password_hash::rand_core::{OsRng, RngCore};
use uuid::Uuid;

use super::files::Files;
use super::server::{self, Trouble};
use crate::platform::App;

const EVERY: u64 = 300;
const FIRST_RETRY: u64 = 30;

/// Seconds until the next round, before jitter: five minutes, or 30 s doubling
/// up to five minutes after failures. A `Retry-After` is always respected.
fn delay(failures: u32, retry_after: Option<u64>) -> u64 {
    let base = match failures {
        0 => EVERY,
        n => (FIRST_RETRY << (n - 1).min(4)).min(EVERY),
    };
    base.max(retry_after.unwrap_or(0).min(3600))
}

/// ±10 %, so that servers do not ask in step.
fn jitter(seconds: u64, random: u32) -> Duration {
    let millis = seconds * 1000;
    Duration::from_millis(millis - millis / 10 + u64::from(random) % (millis / 5 + 1))
}

pub(super) async fn run(a: App) {
    let files = Files::from_env();
    let mut failures = 0u32;
    // Soon after start, not all at the same instant.
    tokio::time::sleep(Duration::from_millis(
        500 + u64::from(OsRng.next_u32() % 2000),
    ))
    .await;
    loop {
        let mut retry_after = None;
        match server::poll(&a.pool, &files).await {
            Ok(changed) => {
                failures = 0;
                if changed {
                    // Every open WebSocket re-checks whether it may stay.
                    let _ = a.updates.send(Uuid::nil());
                }
            }
            Err(e) => {
                failures = failures.saturating_add(1);
                if let Trouble::Registry(super::registry::Failure::Refused {
                    retry_after: after,
                    ..
                }) = &e
                {
                    retry_after = *after;
                }
                eprintln!("central: check failed: {e}");
            }
        }
        if let Err(e) = tidy(&a).await {
            eprintln!("central: cleanup failed: {}", e.1);
        }
        tokio::time::sleep(jitter(delay(failures, retry_after), OsRng.next_u32())).await;
    }
}

/// Drop what has expired: sign-in attempts, one-time codes, password tries and,
/// 30 days after a decision, the answers of an application (ENT-10).
async fn tidy(a: &App) -> Result<(), crate::platform::Error> {
    for sql in [
        "DELETE FROM app.central_login_states WHERE expires_at < now()",
        "DELETE FROM app.central_tickets WHERE expires_at < now()",
        "DELETE FROM app.central_link_pending WHERE expires_at < now()",
        "DELETE FROM app.central_app_codes WHERE expires_at < now()",
        "DELETE FROM app.central_emergency_links WHERE expires_at < now()",
        "DELETE FROM app.entry_attempts WHERE at < now() - interval '1 day'",
        "DELETE FROM app.entry_requests WHERE status IN ('rejected','joined') AND decided_at < now() - interval '30 days'",
        "UPDATE app.entry_requests SET answers = '[]' WHERE decided_at < now() - interval '30 days' AND answers <> '[]'",
    ] {
        sqlx::query(sql).execute(&a.pool).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sta_6_backs_off_after_failures_and_respects_retry_after() {
        assert_eq!(delay(0, None), 300);
        assert_eq!(
            [1, 2, 3, 4, 5, 60].map(|n| delay(n, None)),
            [30, 60, 120, 240, 300, 300]
        );
        assert_eq!(delay(1, Some(90)), 90);
        assert_eq!(delay(0, Some(10)), 300);
        assert_eq!(jitter(300, 0), Duration::from_secs(270));
        assert!(jitter(300, u32::MAX) <= Duration::from_secs(330));
    }
}
