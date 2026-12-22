use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use thiserror::Error;
use uuid::Uuid;

use crate::cache::{CacheStore, CachedChannel, CachedMessage, CachedNote, CachedServer};
use crate::vault_sync::{VaultEntry, vault_entries_from_metadata};

#[derive(Debug, Error)]
pub enum ClientError {
    #[error("network error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("cache error: {0}")]
    Cache(#[from] crate::cache::CacheError),
    #[error("vault error: {0}")]
    Vault(#[from] crate::vault_sync::VaultSyncError),
    #[error("server error ({0}): {1}")]
    Api(u16, String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MeProfile {
    pub id: String,
    pub username: String,
    pub display_name: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub bio: Option<String>,
    #[serde(default)]
    pub avatar_color: Option<String>,
    #[serde(default)]
    pub preferences: Option<Value>,
}

#[derive(Debug, Clone)]
pub enum SyncStatus {
    OnlineSynced {
        servers: usize,
        channels: usize,
        messages: usize,
        notes: usize,
    },
    OfflineCached {
        reason: String,
    },
}

pub struct SynaClient {
    base_url: String,
    http: Client,
    client_label: String,
}

impl SynaClient {
    pub fn new(
        base_url: impl Into<String>,
        client_label: impl Into<String>,
    ) -> Result<Self, ClientError> {
        let http = Client::builder().cookie_store(true).build()?;
        Ok(Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            http,
            client_label: client_label.into(),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn url(&self, path: &str) -> String {
        format!("{}/api/v1{}", self.base_url, path)
    }

    pub async fn login(&self, email: &str, password: &str) -> Result<Value, ClientError> {
        let res = self
            .http
            .post(self.url("/login"))
            .header("X-SynaLogue", "1")
            .header("X-SynaLogue-Client", &self.client_label)
            .json(&json!({ "email": email, "password": password }))
            .send()
            .await?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("로그인에 실패했습니다.")
                .to_string();
            return Err(ClientError::Api(status.as_u16(), msg));
        }
        Ok(body)
    }

    pub async fn me(&self) -> Result<MeProfile, ClientError> {
        let res = self
            .http
            .get(self.url("/me"))
            .header("X-SynaLogue", "1")
            .send()
            .await?;
        let status = res.status();
        if !status.is_success() {
            let txt = res.text().await.unwrap_or_default();
            return Err(ClientError::Api(status.as_u16(), txt));
        }
        Ok(res.json().await?)
    }

    pub async fn vault_entries(&self) -> Result<Vec<Value>, ClientError> {
        let mut all = Vec::new();
        let mut after: Option<String> = None;
        loop {
            let mut url = self.url("/vault/entries?limit=500");
            if let Some(cursor) = &after {
                url.push_str(&format!("&after={cursor}"));
            }
            let res = self.http.get(url).header("X-SynaLogue", "1").send().await?;
            let status = res.status();
            if !status.is_success() {
                let txt = res.text().await.unwrap_or_default();
                return Err(ClientError::Api(status.as_u16(), txt));
            }
            let body: Value = res.json().await?;
            all.extend(
                body.get("entries")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default(),
            );
            after = body
                .get("next_cursor")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if after.is_none() {
                break;
            }
        }
        Ok(all)
    }

    pub async fn sync_vault_entries(&self) -> Result<Vec<VaultEntry>, ClientError> {
        let metadata = self.vault_entries().await?;
        let mut contents = BTreeMap::new();
        for entry in &metadata {
            if entry.get("kind").and_then(Value::as_str) == Some("file") {
                let id = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ClientError::Api(500, "vault entry id missing".into()))?;
                contents.insert(id.to_string(), self.vault_entry_content(id).await?);
            }
        }
        Ok(vault_entries_from_metadata(&metadata, &contents)?)
    }

    pub async fn vault_entry_content(&self, id: &str) -> Result<Vec<u8>, ClientError> {
        let res = self
            .http
            .get(self.url(&format!("/vault/entries/{id}/content")))
            .header("X-SynaLogue", "1")
            .send()
            .await?;
        let status = res.status();
        if !status.is_success() {
            let txt = res.text().await.unwrap_or_default();
            return Err(ClientError::Api(status.as_u16(), txt));
        }
        Ok(res.bytes().await?.to_vec())
    }

    pub async fn create_vault_entry(
        &self,
        parent_id: Option<&str>,
        name: &str,
        kind: &str,
    ) -> Result<Value, ClientError> {
        let res = self
            .http
            .post(self.url("/vault/entries"))
            .header("X-SynaLogue", "1")
            .json(&json!({ "parent_id": parent_id, "name": name, "kind": kind }))
            .send()
            .await?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("vault entry 생성에 실패했습니다.")
                .to_string();
            return Err(ClientError::Api(status.as_u16(), msg));
        }
        Ok(body)
    }

    pub async fn put_vault_entry_content(
        &self,
        id: &str,
        version: i32,
        bytes: Vec<u8>,
    ) -> Result<Value, ClientError> {
        let res = self
            .http
            .put(self.url(&format!("/vault/entries/{id}/content")))
            .header("X-SynaLogue", "1")
            .header("If-Match", format!("\"{version}\""))
            .body(bytes)
            .send()
            .await?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("vault entry 저장에 실패했습니다.")
                .to_string();
            return Err(ClientError::Api(status.as_u16(), msg));
        }
        Ok(body)
    }

    /// Pulls servers, channels, recent messages, and notes into local SQLite CacheStore.
    /// If the server is unreachable, returns `SyncStatus::OfflineCached` without losing cached data.
    pub async fn sync_all(&self, cache: &mut CacheStore) -> Result<SyncStatus, ClientError> {
        let srv_res = match self
            .http
            .get(self.url("/servers"))
            .header("X-SynaLogue", "1")
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                return Ok(SyncStatus::OfflineCached {
                    reason: format!("HTTP {}", r.status().as_u16()),
                });
            }
            Err(e) => {
                return Ok(SyncStatus::OfflineCached {
                    reason: e.to_string(),
                });
            }
        };

        let srv_val: Value = srv_res.json().await.unwrap_or_else(|_| json!([]));
        let srv_arr = srv_val
            .as_array()
            .or_else(|| srv_val.get("servers").and_then(Value::as_array))
            .cloned()
            .unwrap_or_default();

        let servers: Vec<CachedServer> = srv_arr
            .iter()
            .filter_map(|s| {
                Some(CachedServer {
                    id: s.get("id")?.as_str()?.to_string(),
                    name: s.get("name")?.as_str()?.to_string(),
                    owner_id: s.get("owner_id")?.as_str()?.to_string(),
                })
            })
            .collect();
        cache.upsert_servers(&servers)?;

        let mut total_channels = 0usize;
        let mut total_messages = 0usize;
        for srv in &servers {
            if let Ok(detail_res) = self
                .http
                .get(self.url(&format!("/servers/{}", srv.id)))
                .header("X-SynaLogue", "1")
                .send()
                .await
                && detail_res.status().is_success()
                && let Ok(detail) = detail_res.json::<Value>().await
            {
                let channels: Vec<CachedChannel> = detail
                    .get("channels")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|c| {
                                Some(CachedChannel {
                                    id: c.get("id")?.as_str()?.to_string(),
                                    server_id: srv.id.clone(),
                                    project_id: c
                                        .get("project_id")
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string),
                                    name: c.get("name")?.as_str()?.to_string(),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                total_channels += channels.len();
                cache.upsert_channels(&channels)?;

                for ch in &channels {
                    if let Ok(mres) = self
                        .http
                        .get(self.url(&format!("/servers/{}/channels/{}/messages", srv.id, ch.id)))
                        .header("X-SynaLogue", "1")
                        .send()
                        .await
                        && mres.status().is_success()
                        && let Ok(marr) = mres.json::<Vec<Value>>().await
                    {
                        let msgs: Vec<CachedMessage> = marr
                            .iter()
                            .filter_map(|m| {
                                let agent_slug = m
                                    .get("agent")
                                    .and_then(|a| a.get("slug"))
                                    .and_then(Value::as_str)
                                    .map(ToString::to_string);
                                let author_name = m
                                    .get("agent")
                                    .and_then(|a| a.get("name"))
                                    .and_then(Value::as_str)
                                    .or_else(|| m.get("author_id").and_then(Value::as_str))
                                    .unwrap_or("멤버")
                                    .to_string();
                                Some(CachedMessage {
                                    id: m.get("id")?.as_str()?.to_string(),
                                    server_id: srv.id.clone(),
                                    channel_id: ch.id.clone(),
                                    author_name,
                                    agent_slug,
                                    body: m.get("body")?.as_str()?.to_string(),
                                    seq: m.get("seq").and_then(Value::as_i64).unwrap_or(0),
                                    created_at: m
                                        .get("created_at")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                })
                            })
                            .collect();
                        total_messages += msgs.len();
                        cache.upsert_messages(&msgs)?;
                    }
                }
            }
        }

        let mut total_notes = 0usize;
        if let Ok(nres) = self
            .http
            .get(self.url("/notes"))
            .header("X-SynaLogue", "1")
            .send()
            .await
            && nres.status().is_success()
            && let Ok(narr) = nres.json::<Vec<Value>>().await
        {
            let notes: Vec<CachedNote> = narr
                .iter()
                .filter_map(|n| {
                    Some(CachedNote {
                        id: n.get("id")?.as_str()?.to_string(),
                        title: n.get("title")?.as_str()?.to_string(),
                        body: n
                            .get("body")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        version: n.get("version").and_then(Value::as_i64).unwrap_or(1) as i32,
                        trashed: n.get("trashed").and_then(Value::as_bool).unwrap_or(false),
                        dirty_local: false,
                    })
                })
                .collect();
            total_notes = notes.len();
            cache.upsert_notes(&notes)?;
        }

        Ok(SyncStatus::OnlineSynced {
            servers: servers.len(),
            channels: total_channels,
            messages: total_messages,
            notes: total_notes,
        })
    }

    pub async fn post_message_or_queue(
        &self,
        cache: &mut CacheStore,
        server_id: &str,
        channel_id: &str,
        body: &str,
    ) -> Result<bool, ClientError> {
        let client_id = Uuid::now_v7().to_string();
        let payload = json!({
            "server_id": server_id,
            "channel_id": channel_id,
            "body": body,
            "client_id": client_id,
        });
        let attempt = self
            .http
            .post(self.url(&format!(
                "/servers/{server_id}/channels/{channel_id}/messages"
            )))
            .header("X-SynaLogue", "1")
            .json(&json!({ "body": body, "client_id": client_id }))
            .send()
            .await;

        match attempt {
            Ok(r) if r.status().is_success() => Ok(true),
            _ => {
                cache.enqueue_outbox("message", &payload.to_string())?;
                Ok(false)
            }
        }
    }
}
