use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use synalogue_client_core::{CouchAuth, LiveSyncClient, LiveSyncConfig};
use synalogue_livesync_codec::{EncodeOptions, encode_entry};
use synalogue_vault_core::VaultPath;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

#[derive(Default)]
struct MockCouchState {
    seq: u64,
    docs: HashMap<String, (u64, Value)>,
    locals: HashMap<String, Value>,
    fail_bulk_once: bool,
}

impl MockCouchState {
    fn put_doc(&mut self, mut doc: Value) -> String {
        let id = doc["_id"].as_str().unwrap().to_string();
        let next_gen = self
            .docs
            .get(&id)
            .and_then(|(_, d)| d["_rev"].as_str())
            .and_then(|r| r.split('-').next())
            .and_then(|g| g.parse::<u64>().ok())
            .unwrap_or(0)
            + 1;
        let rev = format!("{next_gen}-{:032x}", self.seq + 1);
        doc["_rev"] = Value::String(rev.clone());
        self.seq += 1;
        self.docs.insert(id, (self.seq, doc));
        rev
    }
}

async fn spawn_mock_couch(state: Arc<Mutex<MockCouchState>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let st = state.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end;
                loop {
                    let n = match sock.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = pos + 4;
                        break;
                    }
                }
                let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let mut lines = header_str.lines();
                let req_line = lines.next().unwrap_or_default();
                let parts: Vec<&str> = req_line.split_whitespace().collect();
                let method = parts.first().copied().unwrap_or("GET");
                let target = parts.get(1).copied().unwrap_or("/");
                let mut content_len = 0usize;
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                while buf.len() < header_end + content_len {
                    let n = match sock.read(&mut tmp).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body_bytes = &buf[header_end..buf.len().min(header_end + content_len)];

                let (path_only, query) = target.split_once('?').unwrap_or((target, ""));
                let (status, resp_json) = handle_couch(&st, method, path_only, query, body_bytes);
                let resp_body = serde_json::to_vec(&resp_json).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    resp_body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(&resp_body).await;
            });
        }
    });
    format!("http://{addr}")
}

fn handle_couch(
    state: &Arc<Mutex<MockCouchState>>,
    method: &str,
    path: &str,
    query: &str,
    body: &[u8],
) -> (u16, Value) {
    let mut st = state.lock().unwrap();
    if method == "POST" && path.ends_with("/_bulk_docs") {
        if st.fail_bulk_once {
            st.fail_bulk_once = false;
            return (
                503,
                json!({"error": "service_unavailable", "reason": "simulated_outage"}),
            );
        }
        let v: Value = serde_json::from_slice(body).unwrap();
        let mut results = Vec::new();
        for doc in v["docs"].as_array().unwrap() {
            let id = doc["_id"].as_str().unwrap().to_string();
            let rev = st.put_doc(doc.clone());
            results.push(json!({"ok": true, "id": id, "rev": rev}));
        }
        return (201, Value::Array(results));
    }
    if method == "GET" && path.ends_with("/_changes") {
        let since: u64 = query
            .split('&')
            .find_map(|kv| kv.strip_prefix("since="))
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let mut items: Vec<(u64, Value)> = st
            .docs
            .values()
            .filter(|(seq, _)| *seq > since)
            .cloned()
            .collect();
        items.sort_by_key(|(seq, _)| *seq);
        let results: Vec<Value> = items
            .into_iter()
            .map(|(seq, doc)| {
                let id = doc["_id"].as_str().unwrap_or_default().to_string();
                let rev = doc["_rev"].as_str().unwrap_or_default().to_string();
                json!({"seq": seq.to_string(), "id": id, "changes": [{"rev": rev}], "doc": doc})
            })
            .collect();
        return (
            200,
            json!({"results": results, "last_seq": st.seq.to_string()}),
        );
    }
    if method == "POST" && path.ends_with("/_all_docs") {
        let v: Value = serde_json::from_slice(body).unwrap();
        let keys = v["keys"].as_array().unwrap();
        let rows: Vec<Value> = keys
            .iter()
            .map(|k| {
                let key = k.as_str().unwrap();
                if let Some((_, doc)) = st.docs.get(key) {
                    json!({"id": key, "key": key, "doc": doc})
                } else {
                    json!({"key": key, "error": "not_found"})
                }
            })
            .collect();
        return (200, json!({"rows": rows}));
    }
    if method == "PUT" && path.contains("/_local/") {
        let v: Value = serde_json::from_slice(body).unwrap_or(json!({}));
        st.locals.insert(path.to_string(), v);
        return (201, json!({"ok": true, "id": path, "rev": "0-1"}));
    }
    (404, json!({"error": "not_found"}))
}

#[tokio::test]
async fn standalone_couchdb_outbox_crash_recovery_active_edit_buffer_missing_chunks_and_merge() {
    let state = Arc::new(Mutex::new(MockCouchState::default()));
    let base_url = spawn_mock_couch(state.clone()).await;

    let tmp = tempdir().unwrap();
    let vault_dir = tmp.path().join("vault");
    std::fs::create_dir_all(&vault_dir).unwrap();
    let db_path = tmp.path().join("state.db");
    let profile_id = Uuid::now_v7();

    let cfg = LiveSyncConfig {
        profile_id,
        client_id: "win-desktop-1".to_string(),
        base_url: base_url.clone(),
        db_name: "personal_vault".to_string(),
        auth: CouchAuth::Basic {
            username: "standalone_user".to_string(),
            password: "standalone_password".to_string(),
        },
        encode_options: EncodeOptions {
            chunk_size: 32,
            ..Default::default()
        },
    };

    // 1. Offline / transient failure retains durable outbox across client restart
    state.lock().unwrap().fail_bulk_once = true;
    let p1 = VaultPath::parse("_templates/한글노트.md").unwrap();
    let initial_text = b"line1\nline2\nline3\nline4\n";
    {
        let client = LiveSyncClient::new(cfg.clone(), &db_path).unwrap();
        client.queue_local_upsert(&p1, initial_text, 100).unwrap();
        let rep = client.sync_once(&vault_dir, &HashSet::new()).await.unwrap();
        assert_eq!(rep.push_failed, 1);
        assert_eq!(rep.pushed, 0);
    }
    // Simulate process restart with new LiveSyncClient instance against same SQLite file
    let client = LiveSyncClient::new(cfg.clone(), &db_path).unwrap();
    let rep2 = client.sync_once(&vault_dir, &HashSet::new()).await.unwrap();
    assert_eq!(rep2.pushed, 1);
    assert_eq!(rep2.push_failed, 0);
    assert_eq!(
        std::fs::read(vault_dir.join("_templates/한글노트.md")).unwrap(),
        initial_text
    );

    // 2. Remote writes:
    //    - broken.md with a missing chunk (must defer without stalling unrelated files!)
    //    - ok.bin (binary asset)
    //    - active edit on _templates/한글노트.md (must buffer durably without overwriting disk!)
    {
        let mut st = state.lock().unwrap();
        let broken_path = VaultPath::parse("broken.md").unwrap();
        let broken_enc = encode_entry(
            &broken_path,
            b"needs missing chunk",
            &EncodeOptions::default(),
        )
        .unwrap();
        // Push parent ONLY, deliberately omitting its leaf chunk!
        st.put_doc(serde_json::to_value(&broken_enc.entry).unwrap());

        let bin_path = VaultPath::parse("assets/icon.bin").unwrap();
        let bin_bytes = vec![0x00, 0x01, 0xfe, 0xff, 0x42];
        let bin_enc = encode_entry(&bin_path, &bin_bytes, &EncodeOptions::default()).unwrap();
        for c in &bin_enc.chunks {
            st.put_doc(serde_json::to_value(c).unwrap());
        }
        st.put_doc(serde_json::to_value(&bin_enc.entry).unwrap());

        let remote_edit = b"line1\nline2\nline3\nline4-remote\n";
        let edit_enc = encode_entry(&p1, remote_edit, &EncodeOptions::default()).unwrap();
        for c in &edit_enc.chunks {
            st.put_doc(serde_json::to_value(c).unwrap());
        }
        st.put_doc(serde_json::to_value(&edit_enc.entry).unwrap());
    }

    // Local user is actively editing _templates/한글노트.md (non-overlapping top line edit!)
    std::fs::write(
        vault_dir.join("_templates/한글노트.md"),
        b"line1-local\nline2\nline3\nline4\n",
    )
    .unwrap();
    let mut active = HashSet::new();
    active.insert(p1.as_str().to_string());

    let rep3 = client.sync_once(&vault_dir, &active).await.unwrap();
    // Unrelated binary file progressed despite broken.md missing chunk!
    assert_eq!(
        std::fs::read(vault_dir.join("assets/icon.bin")).unwrap(),
        vec![0x00, 0x01, 0xfe, 0xff, 0x42]
    );
    assert_eq!(rep3.deferred_missing_chunks.len(), 1);
    assert_eq!(rep3.deferred_missing_chunks[0].0, "broken.md");
    // Active edit file was NOT overwritten on disk and remote change was buffered durably!
    assert_eq!(rep3.buffered_active_edits, vec!["_templates/한글노트.md"]);
    assert_eq!(
        std::fs::read(vault_dir.join("_templates/한글노트.md")).unwrap(),
        b"line1-local\nline2\nline3\nline4\n"
    );

    // 3. When user releases active edit, draining buffered incoming performs true-ancestor 3-way merge!
    let drained = client
        .drain_incoming_for_path(&vault_dir, &p1)
        .unwrap()
        .unwrap();
    assert_eq!(drained.pulled_merged, 1);
    assert_eq!(
        std::fs::read(vault_dir.join("_templates/한글노트.md")).unwrap(),
        b"line1-local\nline2\nline3\nline4-remote\n"
    );

    // Push the cleanly merged result from step 3 so both sides share the merged common ancestor
    let rep_merge_push = client.sync_once(&vault_dir, &HashSet::new()).await.unwrap();
    assert_eq!(rep_merge_push.pushed, 1);

    // 4. Overlapping edit creates lossless conflict sibling copy while preserving local file!
    {
        let mut st = state.lock().unwrap();
        let conflict_remote = b"line1-conflict-remote\nline2\nline3\nline4-remote\n";
        let enc = encode_entry(&p1, conflict_remote, &EncodeOptions::default()).unwrap();
        for c in &enc.chunks {
            st.put_doc(serde_json::to_value(c).unwrap());
        }
        st.put_doc(serde_json::to_value(&enc.entry).unwrap());
    }
    std::fs::write(
        vault_dir.join("_templates/한글노트.md"),
        b"line1-conflict-local\nline2\nline3\nline4-remote\n",
    )
    .unwrap();
    let rep4 = client.sync_once(&vault_dir, &HashSet::new()).await.unwrap();
    assert_eq!(rep4.pulled_conflicts.len(), 1);
    assert_eq!(
        std::fs::read(vault_dir.join("_templates/한글노트.md")).unwrap(),
        b"line1-conflict-local\nline2\nline3\nline4-remote\n"
    );
    assert_eq!(
        std::fs::read(vault_dir.join(&rep4.pulled_conflicts[0])).unwrap(),
        b"line1-conflict-remote\nline2\nline3\nline4-remote\n"
    );

    // Verify remote _local checkpoint was written
    assert!(
        state
            .lock()
            .unwrap()
            .locals
            .keys()
            .any(|k| k.contains("_local/synalogue_desktop_win-desktop-1"))
    );
}
