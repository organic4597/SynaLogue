use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum ProfileError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid server URL: {0}")]
    InvalidUrl(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerKind {
    Main,
    SelfHosted,
    CouchDb,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerProfile {
    pub id: Uuid,
    pub name: String,
    pub base_url: String,
    #[serde(default)]
    pub instance_id: Option<Uuid>,
    pub kind: ServerKind,
    #[serde(default)]
    pub local_vault_dir: Option<PathBuf>,
}

impl ServerProfile {
    pub fn normalize_url(raw: &str) -> Result<String, ProfileError> {
        let trimmed = raw.trim().trim_end_matches('/');
        if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
            return Err(ProfileError::InvalidUrl(raw.to_string()));
        }
        Ok(trimmed.to_string())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProfileStore {
    pub active_id: Option<Uuid>,
    pub profiles: Vec<ServerProfile>,
}

impl ProfileStore {
    pub fn with_defaults() -> Self {
        let main_id = Uuid::now_v7();
        let local_id = Uuid::now_v7();
        Self {
            active_id: Some(main_id),
            profiles: vec![
                ServerProfile {
                    id: main_id,
                    name: "SynaLogue 메인 서버".to_string(),
                    base_url: "https://synalogue.pyochang.online".to_string(),
                    instance_id: None,
                    kind: ServerKind::Main,
                    local_vault_dir: None,
                },
                ServerProfile {
                    id: local_id,
                    name: "로컬 셀프호스팅 노드".to_string(),
                    base_url: "http://127.0.0.1:39743".to_string(),
                    instance_id: None,
                    kind: ServerKind::SelfHosted,
                    local_vault_dir: None,
                },
            ],
        }
    }

    pub fn load_or_default(path: &Path) -> Result<Self, ProfileError> {
        if !path.exists() {
            return Ok(Self::with_defaults());
        }
        let raw = fs::read_to_string(path)?;
        let store: Self = serde_json::from_str(&raw)?;
        if store.profiles.is_empty() {
            return Ok(Self::with_defaults());
        }
        Ok(store)
    }

    pub fn save(&self, path: &Path) -> Result<(), ProfileError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let data = serde_json::to_string_pretty(self)?;
        fs::write(path, data)?;
        Ok(())
    }

    pub fn add_profile(
        &mut self,
        name: &str,
        raw_url: &str,
        kind: ServerKind,
        local_vault_dir: Option<PathBuf>,
    ) -> Result<&ServerProfile, ProfileError> {
        let base_url = ServerProfile::normalize_url(raw_url)?;
        let id = Uuid::now_v7();
        self.profiles.push(ServerProfile {
            id,
            name: name.trim().to_string(),
            base_url,
            instance_id: None,
            kind,
            local_vault_dir,
        });
        if self.active_id.is_none() {
            self.active_id = Some(id);
        }
        Ok(self.profiles.last().expect("pushed profile"))
    }

    /// Updates a server profile's URL when its domain changes while preserving its instance_id and local cache.
    pub fn update_url(&mut self, profile_id: Uuid, new_url: &str) -> Result<bool, ProfileError> {
        let normalized = ServerProfile::normalize_url(new_url)?;
        if let Some(p) = self.profiles.iter_mut().find(|p| p.id == profile_id) {
            p.base_url = normalized;
            return Ok(true);
        }
        Ok(false)
    }

    pub fn active(&self) -> Option<&ServerProfile> {
        self.active_id
            .and_then(|id| self.profiles.iter().find(|p| p.id == id))
            .or_else(|| self.profiles.first())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_store_roundtrip_and_domain_migration() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("profiles.json");
        let mut store = ProfileStore::load_or_default(&file).unwrap();
        assert_eq!(store.profiles.len(), 2);

        let added = store
            .add_profile(
                "사내 셀프호스트",
                "https://node-a.example.com/",
                ServerKind::SelfHosted,
                None,
            )
            .unwrap()
            .id;
        assert!(
            store
                .update_url(added, "https://node-b.example.com")
                .unwrap()
        );
        store.save(&file).unwrap();

        let reloaded = ProfileStore::load_or_default(&file).unwrap();
        let found = reloaded.profiles.iter().find(|p| p.id == added).unwrap();
        assert_eq!(found.base_url, "https://node-b.example.com");

        let couch = store
            .add_profile(
                "개인 CouchDB",
                "https://couch.example.com",
                ServerKind::CouchDb,
                None,
            )
            .unwrap();
        assert_eq!(couch.kind, ServerKind::CouchDb);
        assert!(couch.instance_id.is_none());
        assert!(couch.local_vault_dir.is_none());
    }
}
