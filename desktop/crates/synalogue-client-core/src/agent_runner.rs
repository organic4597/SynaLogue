use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;
use thiserror::Error;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[derive(Debug, Error)]
pub enum RunnerError {
    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentRunnerConfig {
    pub base_url: String,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub token_file: Option<PathBuf>,
    /// Local command executed when a handoff/mention arrives (receives event JSON on stdin).
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueEvent {
    pub delivery_id: String,
    pub kind: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Default)]
pub struct WakeReport {
    pub received: usize,
    pub acked: usize,
    pub failed: usize,
}

impl AgentRunnerConfig {
    async fn try_refresh(&mut self, http: &Client) -> Result<bool, RunnerError> {
        let Some(ref rt) = self.refresh_token else {
            return Ok(false);
        };
        let url = format!(
            "{}/api/v1/agent-sessions/refresh",
            self.base_url.trim_end_matches('/')
        );
        let res = http
            .post(url)
            .json(&json!({ "refresh_token": rt }))
            .send()
            .await?;
        if !res.status().is_success() {
            return Ok(false);
        }
        let body: Value = res.json().await?;
        if let Some(at) = body.get("access_token").and_then(Value::as_str) {
            self.access_token = at.to_string();
            if let Some(new_rt) = body.get("refresh_token").and_then(Value::as_str) {
                self.refresh_token = Some(new_rt.to_string());
            }
            if let Some(ref tf) = self.token_file {
                if let Some(parent) = tf.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let data = serde_json::to_string_pretty(&json!({
                    "access_token": self.access_token,
                    "refresh_token": self.refresh_token,
                }))?;
                std::fs::write(tf, data)?;
            }
            return Ok(true);
        }
        Ok(false)
    }

    /// Polls the durable agent queue once, wakes the configured local CLI agent for each event,
    /// and acks delivered items when the local command exits 0.
    pub async fn poll_and_wake_once(&mut self) -> Result<WakeReport, RunnerError> {
        let http = Client::new();
        let queue_url = format!("{}/api/v1/agent/queue", self.base_url.trim_end_matches('/'));
        let mut res = http
            .get(&queue_url)
            .bearer_auth(&self.access_token)
            .send()
            .await?;
        if res.status().as_u16() == 401 && self.try_refresh(&http).await? {
            res = http
                .get(&queue_url)
                .bearer_auth(&self.access_token)
                .send()
                .await?;
        }
        if !res.status().is_success() {
            return Ok(WakeReport::default());
        }

        let body: Value = res.json().await?;
        let items: Vec<QueueEvent> = body
            .get("items")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let mut report = WakeReport {
            received: items.len(),
            acked: 0,
            failed: 0,
        };

        for ev in items {
            let mut child = Command::new(&self.command)
                .args(&self.args)
                .env("SYNALOGUE_URL", &self.base_url)
                .env("SYNALOGUE_EVENT_KIND", &ev.kind)
                .stdin(std::process::Stdio::piped())
                .spawn()?;
            if let Some(mut stdin) = child.stdin.take() {
                let bytes = serde_json::to_vec(&ev)?;
                let _ = stdin.write_all(&bytes).await;
                let _ = stdin.shutdown().await;
            }
            let status = child.wait().await?;
            if status.success() {
                let ack_url = format!(
                    "{}/api/v1/agent/queue/{}/ack",
                    self.base_url.trim_end_matches('/'),
                    ev.delivery_id
                );
                let ack_res = http
                    .post(ack_url)
                    .bearer_auth(&self.access_token)
                    .send()
                    .await?;
                if ack_res.status().is_success() {
                    report.acked += 1;
                } else {
                    report.failed += 1;
                }
            } else {
                report.failed += 1;
            }
        }
        Ok(report)
    }
}
