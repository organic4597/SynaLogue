use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read},
    path::Path,
    process::{Command, Stdio},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use spike_core::{Choice, Core};

fn call(core: &Core, method: &str, path: &str, version: Option<i64>, body: Value) -> (u16, Value) {
    let headers = version
        .map(|v| HashMap::from([("If-Match".to_string(), v.to_string())]))
        .unwrap_or_default();
    let body = if body.is_null() {
        Vec::new()
    } else {
        body.to_string().into_bytes()
    };
    let r = core.api(method, &format!("/api/v1{path}"), &headers, &body);
    (
        r.status,
        serde_json::from_slice(&r.body).unwrap_or(Value::Null),
    )
}

fn get(core: &Core, path: &str) -> Value {
    let (status, value) = call(core, "GET", path, None, Value::Null);
    assert_eq!(status, 200, "GET {path}: {value}");
    value
}

fn open() -> (tempfile::TempDir, Core) {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path()).unwrap();
    (dir, core)
}

fn create(core: &Core, title: &str, body: &str) -> String {
    let (status, v) = call(
        core,
        "POST",
        "/notes",
        None,
        json!({"title": title, "body": body}),
    );
    assert_eq!(status, 200, "{v}");
    v["id"].as_str().unwrap().to_string()
}

const TRICKY: &str = "한글 본문\r\n조합 ᄒ ㅎ\t끝 공백  \n\n😀\u{0}\n";

#[test]
fn child_writer() {
    let Ok(dir) = std::env::var("SPIKE_CHILD_DIR") else {
        return;
    };
    let core = Core::open(Path::new(&dir)).unwrap();
    let id = create(&core, "kill", "old");
    let (status, v) = call(
        &core,
        "PUT",
        &format!("/notes/{id}"),
        Some(1),
        json!({"title": "kill", "body": TRICKY}),
    );
    assert_eq!(status, 200, "{v}");
    println!("\nSAVED {id}");
    std::thread::sleep(std::time::Duration::from_secs(60));
}

#[test]
fn save_survives_process_kill() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "child_writer", "--nocapture"])
        .env("SPIKE_CHILD_DIR", dir.path())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let id = BufReader::new(child.stdout.take().unwrap())
        .lines()
        .map(Result::unwrap)
        .find_map(|l| l.strip_prefix("SAVED ").map(str::to_string))
        .expect("child saved");
    child.kill().unwrap();
    assert!(!child.wait().unwrap().success());

    let core = Core::open(dir.path()).unwrap();
    let note = get(&core, &format!("/notes/{id}"));
    assert_eq!(note["body"].as_str().unwrap().as_bytes(), TRICKY.as_bytes());
    assert_eq!(note["version"], 2);
}

#[test]
fn stale_if_match_is_rejected() {
    let (_dir, core) = open();
    let id = create(&core, " 제목 ", "a");
    let path = format!("/notes/{id}");
    let put = |v, body: &str| {
        call(
            &core,
            "PUT",
            &path,
            v,
            json!({"title": "제목", "body": body}),
        )
    };
    assert_eq!(put(Some(1), "b").0, 200);
    assert_eq!(put(Some(1), "c").0, 409);
    assert_eq!(put(None, "c").0, 400);
    assert_eq!(get(&core, &path)["body"], "b");
    // Unchanged content keeps the version.
    assert_eq!(put(Some(2), "b").1["version"], 2);
    assert_eq!(get(&core, &format!("{path}/versions"))[0]["version"], 2);
}

#[test]
fn every_conflict_choice_keeps_both_texts() {
    for choice in [Choice::Local, Choice::Server, Choice::Both] {
        let (_dir, core) = open();
        let id = core.conflict_create().unwrap();
        assert_eq!(core.conflict_create().unwrap(), id);
        let before = core.conflict_list().unwrap();
        assert_eq!(before.len(), 1);
        let (local, server) = (before[0].local_body.clone(), before[0].server_body.clone());
        assert_ne!(local, server);

        core.conflict_resolve(&id, choice).unwrap();
        assert!(core.conflict_list().unwrap().is_empty());
        let mine = get(&core, &format!("/notes/{id}"))["body"].clone();
        let recovery = core.recovery_list().unwrap();
        match choice {
            Choice::Local => {
                assert_eq!(mine, local.as_str());
                assert_eq!(recovery[0].body, server);
            }
            Choice::Server => {
                assert_eq!(mine, server.as_str());
                assert_eq!(recovery[0].body, local);
            }
            Choice::Both => {
                assert_eq!(mine, server.as_str());
                assert!(recovery.is_empty());
                let copy = get(&core, "/notes")
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|n| n["title"].as_str().unwrap().contains("(이 PC 사본 "))
                    .unwrap()
                    .clone();
                assert_eq!(copy["body"], local.as_str());
            }
        }
        assert!(core.conflict_resolve(&id, choice).is_err());
    }
}

#[test]
fn seed_runs_once() {
    let (dir, core) = open();
    assert_eq!(core.note_count().unwrap(), 2000);
    let list = get(&core, "/notes?summary=1");
    let big = list
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["title"] == "큰 문서 1MB")
        .unwrap();
    assert_eq!(big["body_loaded"], false);
    let big = get(&core, &format!("/notes/{}", big["id"].as_str().unwrap()));
    assert!(big["body"].as_str().unwrap().len() >= 1024 * 1024);
    create(&core, "추가", "");
    drop(core);
    assert_eq!(Core::open(dir.path()).unwrap().note_count().unwrap(), 2001);
}

#[test]
fn boot_endpoints_attachment_and_chat() {
    let (_dir, core) = open();
    for path in [
        "/me?optional=1",
        "/servers",
        "/notes?summary=1",
        "/notifications/summary",
        "/notifications?unread_only=true&limit=6",
        "/me/agents",
        "/drafts",
        "/oauth/providers",
        "/catalog/items?sort=updated_desc",
        "/catalog/tree",
        "/catalog/views",
        "/workspace",
        "/social/conversations",
    ] {
        get(&core, path);
    }
    assert_eq!(call(&core, "GET", "/nope", None, Value::Null).0, 404);
    assert_eq!(call(&core, "POST", "/nope", None, Value::Null).0, 501);

    let pdf_note = get(&core, "/notes?summary=1&q=PDF%20%EC%8B%9C%ED%97%98")[0]["id"].clone();
    let base = format!("/notes/{}/attachments", pdf_note.as_str().unwrap());
    let file = get(&core, &base)["attachments"][0]["id"].clone();
    let r = core.api(
        "GET",
        &format!("/api/v1{base}/{}", file.as_str().unwrap()),
        &HashMap::new(),
        &[],
    );
    assert!(r.status == 200 && r.body.starts_with(b"%PDF-"));

    let sid = get(&core, "/servers")[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let cid = get(&core, &format!("/servers/{sid}"))["channels"][0]["id"].clone();
    let path = format!("/servers/{sid}/channels/{}/messages", cid.as_str().unwrap());
    let message = json!({"body": "안녕하세요 조합 시험", "client_id": "c1"});
    let first = call(&core, "POST", &path, None, message.clone()).1;
    assert_eq!(call(&core, "POST", &path, None, message).1, first);
    let list = get(&core, &path);
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert_eq!(list[1]["body"], "안녕하세요 조합 시험");
}

#[test]
fn trash_restore_delete() {
    let (_dir, core) = open();
    let id = create(&core, "휴지통", "x");
    let path = format!("/notes/{id}");
    assert_eq!(call(&core, "DELETE", &path, None, Value::Null).0, 409);
    let trash = |t| {
        call(
            &core,
            "POST",
            &format!("{path}/trash"),
            None,
            json!({"trashed": t}),
        )
        .1
    };
    assert_eq!(trash(true)["trashed"], true);
    assert_eq!(trash(false)["trashed"], false);
    trash(true);
    assert_eq!(call(&core, "DELETE", &path, None, Value::Null).0, 200);
    assert_eq!(call(&core, "GET", &path, None, Value::Null).0, 404);
}

#[test]
fn file_names_are_validated() {
    let (_dir, core) = open();
    for bad in [
        "", ".", "..", "../x", "a/b", "a\\b", "a..b", "C:x", "nul", "COM1.txt", "x.", "x\n",
    ] {
        assert!(core.file_put(bad, &b"x"[..]).is_err(), "{bad:?}");
        assert!(core.file_get(bad).is_err(), "{bad:?}");
    }
    let stored = core.file_put("보고서 1.pdf", &b"abc"[..]).unwrap();
    assert_eq!(stored.size, 3);
    assert_eq!(core.file_get("보고서 1.pdf").unwrap(), b"abc");
}

/// 100MB of non-repeating bytes, produced on the fly.
struct Pattern(u64, u64);

impl Read for Pattern {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = buf.len().min((self.1 - self.0) as usize);
        for b in &mut buf[..n] {
            *b = (self.0.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 56) as u8;
            self.0 += 1;
        }
        Ok(n)
    }
}

fn hash(mut data: impl Read) -> (String, u64) {
    let mut hash = Sha256::new();
    let size = std::io::copy(&mut data, &mut hash).unwrap();
    let hex = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    (hex, size)
}

#[test]
fn hundred_megabyte_file_round_trip() {
    const SIZE: u64 = 100 * 1024 * 1024;
    let (_dir, core) = open();
    let expected = hash(Pattern(0, SIZE));
    let stored = core.file_put("big.bin", Pattern(0, SIZE)).unwrap();
    assert_eq!((stored.sha256, stored.size), expected);
    assert_eq!(hash(core.file_open("big.bin").unwrap()), expected);
}
