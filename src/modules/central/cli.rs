//! `synalogue central <command>`: everything the server's owner does from the
//! terminal. It talks to the same database and key files as the running server.

use std::io::{BufRead, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::PathBuf;
use std::time::Duration;

use reqwest::Method;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::files::{self, Files};
use super::registry::{Failure, Registry, check_url, now};
use super::server::{self, Trouble, text};
use super::sign;
use super::{DEFAULT_REGISTRY_URL, Settings, settings};
use crate::platform::digest;

const HELP: &str = "\
사용법: synalogue central <명령>

  register            중앙 로그인 등록 (중간에 끊겼으면 같은 명령으로 이어서 진행)
                      [--name 이름] [--description 소개] [--language ko]
                      [--listed] [--origin https://주소] [--registry https://중앙]
  status              등록·승인 상태, 마지막 확인, 남은 할 일
  check               지금 바로 중앙에 상태를 묻기
  mode <방식>         로그인 방식: local(기존) | transition(함께) | central(중앙만)
  address <주소>      서버 주소 변경
  rotate-key          서버 키 교체
  recover-key [ID]    개인 키를 잃었을 때 (중앙 관리자 승인 필요)
  new-secret          로그인 비밀 값 새로 받기
  reapply             거절된 서버를 다시 신청
  unregister          중앙 등록 해제 (되돌릴 수 없음)
  emergency-link <사용자이름>
                      중앙에 접속할 수 없을 때 쓰는 10분짜리 한 번용 로그인 링크
  relink <사용자이름> <중앙 계정 ID> [--disconnect]
                      이 서버의 사용자에게 다른 중앙 계정을 연결
                      (--disconnect: 에이전트와 LiveSync 연결도 해제)
  export <새 폴더>    문서·파일·대화를 내보내기";

#[derive(Default)]
struct Args {
    words: Vec<String>,
    name: Option<String>,
    description: Option<String>,
    language: Option<String>,
    origin: Option<String>,
    registry: Option<String>,
    listed: bool,
    disconnect: bool,
}

fn parse(args: Vec<String>) -> Result<Args, Trouble> {
    let mut out = Args::default();
    let mut it = args.into_iter();
    while let Some(arg) = it.next() {
        let slot = match arg.as_str() {
            "--name" => &mut out.name,
            "--description" => &mut out.description,
            "--language" => &mut out.language,
            "--origin" => &mut out.origin,
            "--registry" => &mut out.registry,
            "--listed" => {
                out.listed = true;
                continue;
            }
            "--disconnect" => {
                out.disconnect = true;
                continue;
            }
            a if a.starts_with("--") => return Err(local(format!("모르는 옵션입니다: {a}"))),
            _ => {
                out.words.push(arg);
                continue;
            }
        };
        *slot = Some(
            it.next()
                .ok_or_else(|| local(format!("{arg} 뒤에 값이 필요합니다.")))?,
        );
    }
    Ok(out)
}

fn local(message: impl Into<String>) -> Trouble {
    Trouble::Local(message.into())
}

/// Ask a question; an empty answer at the end of input is "no".
fn ask(question: &str) -> Result<String, Trouble> {
    print!("{question} ");
    std::io::stdout().flush()?;
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line)?;
    Ok(line.trim().to_string())
}

fn yes(question: &str) -> Result<bool, Trouble> {
    let answer = ask(&format!("{question} [예/아니오]"))?;
    Ok(matches!(answer.as_str(), "예" | "yes" | "y" | "Y"))
}

pub(crate) async fn run(pool: PgPool, args: Vec<String>) -> i32 {
    match dispatch(&pool, args).await {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

async fn dispatch(pool: &PgPool, args: Vec<String>) -> Result<(), Trouble> {
    let args = parse(args)?;
    let files = Files::from_env();
    let command = args.words.first().map(String::as_str).unwrap_or("help");
    let rest: Vec<&str> = args.words.iter().skip(1).map(String::as_str).collect();
    match (command, rest.as_slice()) {
        ("register", []) => register(pool, &files, &args).await,
        ("status", []) => status(pool, &files).await,
        ("check", []) => {
            server::poll(pool, &files).await?;
            status(pool, &files).await
        }
        ("mode", [mode]) => set_mode(pool, mode).await,
        ("address", [origin]) => address(pool, &files, origin).await,
        ("rotate-key", []) => rotate_key(pool, &files).await,
        ("recover-key", id) if id.len() <= 1 => {
            recover_key(pool, &files, &args, id.first().copied()).await
        }
        ("new-secret", []) => {
            let registry = server::client(&settings(pool).await?, &files)?;
            server::new_secret(&registry, &files).await?;
            println!("새 로그인 비밀 값을 저장했습니다.");
            Ok(())
        }
        ("reapply", []) => {
            let registry = server::client(&settings(pool).await?, &files)?;
            let v = registry
                .call(Method::POST, "/v1/servers/self/reapply", None)
                .await?;
            server::apply_server(pool, &v).await?;
            println!("다시 신청했습니다. 중앙 관리자의 승인을 기다려 주세요.");
            Ok(())
        }
        ("unregister", []) => unregister(pool, &files).await,
        ("emergency-link", [user]) => emergency_link(pool, user).await,
        ("relink", [user, sub]) => relink(pool, &files, user, sub, args.disconnect).await,
        ("export", [dir]) => export(pool, PathBuf::from(dir)).await,
        ("help", _) => {
            println!("{HELP}");
            Ok(())
        }
        _ => Err(local(HELP)),
    }
}

fn registry_url(s: &Settings, args: &Args) -> Result<String, Trouble> {
    let raw = args
        .registry
        .clone()
        .or_else(|| std::env::var("SYNALOGUE_CENTRAL_URL").ok())
        .filter(|u| !u.trim().is_empty())
        .or_else(|| s.registry_url.clone())
        .unwrap_or_else(|| DEFAULT_REGISTRY_URL.into());
    check_url(&raw).map_err(|e| local(format!("중앙 주소: {e}")))
}

fn check_origin(raw: &str) -> Result<String, Trouble> {
    let origin = raw.trim().trim_end_matches('/').to_string();
    if !origin.starts_with("https://")
        || crate::modules::identity::oauth::validate_origin(&origin).is_err()
    {
        return Err(local(
            "서버 주소는 https://호스트이름 형태여야 합니다 (경로 없이).",
        ));
    }
    Ok(origin)
}

fn server_origin(s: &Settings, args: &Args) -> Result<String, Trouble> {
    let raw = args
        .origin
        .clone()
        .or_else(|| std::env::var("SYNALOGUE_PUBLIC_ORIGIN").ok())
        .filter(|o| !o.trim().is_empty())
        .or_else(|| s.origin.clone())
        .ok_or_else(|| {
            local("서버의 공개 주소를 알 수 없습니다. --origin https://주소 를 붙여 주세요.")
        })?;
    check_origin(&raw)
}

/// Let the running server answer the registry's address proof.
async fn set_pending(
    pool: &PgPool,
    purpose: &str,
    registry: &str,
    origin: &str,
    minutes: i32,
) -> Result<(), Trouble> {
    sqlx::query(
        "UPDATE app.central_settings SET registry_url=$2, pending_purpose=$1, pending_origin=$3,
                pending_expires_at=now()+make_interval(mins => $4)",
    )
    .bind(purpose)
    .bind(registry)
    .bind(origin)
    .bind(minutes)
    .execute(pool)
    .await?;
    Ok(())
}

async fn clear_pending(pool: &PgPool) -> Result<(), Trouble> {
    sqlx::query(
        "UPDATE app.central_settings SET pending_purpose=NULL, pending_origin=NULL,
                pending_expires_at=NULL, registration_id=NULL",
    )
    .execute(pool)
    .await?;
    Ok(())
}

async fn register(pool: &PgPool, files: &Files, args: &Args) -> Result<(), Trouble> {
    let s = settings(pool).await?;
    let removed = s.server_state.as_deref() == Some("removed");
    if let Some(id) = &s.server_id
        && !removed
    {
        // Registered, but perhaps not all of it was saved last time.
        if s.pending_purpose.as_deref() == Some("register") || files.secret()?.is_none() {
            return adopt(pool, files, id, &Value::Null).await;
        }
        println!("이미 등록되어 있습니다 (서버 ID {id}).");
        return status(pool, files).await;
    }
    let url = registry_url(&s, args)?;
    let origin = server_origin(&s, args)?;
    if removed {
        // A removed server's key and ID are never used again.
        files.remove(files::KEY)?;
        files.remove(files::SECRET)?;
        sqlx::query(
            "UPDATE app.central_settings SET server_id=NULL, server_state=NULL, ended=false, ends_at=NULL",
        )
        .execute(pool)
        .await?;
    }
    let name = match args.name.clone().or_else(|| s.name.clone()) {
        Some(name) => name,
        None => ask("중앙에 표시할 서버 이름 (2~40자):")?,
    };
    if !(2..=40).contains(&name.trim().chars().count()) {
        return Err(local(
            "서버 이름은 2~40자여야 합니다. --name 으로 지정할 수 있습니다.",
        ));
    }
    let listed = args.listed;
    let conditions = super::entry::enabled_conditions(pool).await?;
    for attempt in 0..2 {
        let key = files.key_or_new(files::KEY)?;
        set_pending(pool, "register", &url, &origin, 20).await?;
        let registry = Registry::new(&url, None, key.clone());
        let body = json!({
            "public_key": sign::public_key(&key),
            "origin": origin,
            "name": name.trim(),
            "description": args.description.clone().unwrap_or_default(),
            "language": args.language.clone().unwrap_or_else(|| "ko".into()),
            "listed": listed,
            "entry_conditions": conditions,
        });
        return match registry
            .call(Method::POST, "/v1/registrations", Some(&body))
            .await
        {
            Ok(v) if text(&v, "status").as_deref() == Some("registered") => {
                let id = text(&v, "server_id")
                    .ok_or_else(|| local("중앙의 답에 서버 ID가 없습니다."))?;
                save_server_id(pool, &id, &origin).await?;
                adopt(pool, files, &id, &v).await
            }
            Ok(v) => finish_registration(pool, files, &registry, &origin, &v).await,
            Err(e) if e.code() == "key_in_use" && attempt == 0 => {
                files.remove(files::KEY)?;
                continue;
            }
            Err(e) => Err(e.into()),
        };
    }
    Err(local("새 키로도 등록하지 못했습니다."))
}

/// Show the link, wait for the owner's approval, confirm.
async fn finish_registration(
    pool: &PgPool,
    files: &Files,
    registry: &Registry,
    origin: &str,
    opened: &Value,
) -> Result<(), Trouble> {
    let id = text(opened, "registration_id")
        .ok_or_else(|| local("중앙의 답에 등록 번호가 없습니다."))?;
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(local("중앙이 보낸 등록 번호가 올바르지 않습니다."));
    }
    sqlx::query("UPDATE app.central_settings SET registration_id=$1")
        .bind(&id)
        .execute(pool)
        .await?;
    let interval = opened
        .get("interval")
        .and_then(Value::as_u64)
        .unwrap_or(3)
        .clamp(1, 30);
    let expires = opened
        .get("expires_at")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| now() + 900);
    println!(
        "\n브라우저에서 아래 링크를 열고 SynaLogue 계정으로 로그인한 뒤,\n이름·주소·확인 코드를 비교해 주세요. (15분 안에)\n\n  링크: {}\n  확인 코드: {}\n\n서버(synalogue 서비스)는 켜져 있어야 하고 {origin} 으로 접속할 수 있어야 합니다.\n승인을 기다리는 중입니다…",
        text(opened, "approval_url").unwrap_or_default(),
        text(opened, "user_code").unwrap_or_default(),
    );
    let path = format!("/v1/registrations/{id}");
    let confirm_path = format!("{path}/confirm");
    loop {
        let state = match registry.call(Method::GET, &path, None).await {
            Ok(v) => v,
            Err(e) if e.code() == "gone" || e.code() == "not_found" => {
                clear_pending(pool).await?;
                return Err(local(
                    "등록 신청이 끝났습니다. `synalogue central register` 를 다시 실행해 주세요.",
                ));
            }
            Err(e) => return Err(e.into()),
        };
        match text(&state, "status").as_deref() {
            Some("waiting") => {
                if now() > expires + 60 {
                    clear_pending(pool).await?;
                    return Err(local("15분이 지나 신청이 끝났습니다. 다시 실행해 주세요."));
                }
                tokio::time::sleep(Duration::from_secs(interval)).await;
            }
            Some(step @ ("approved" | "confirming")) => {
                let approver = text(&state, "approver")
                    .ok_or_else(|| local("중앙의 답에 승인한 계정이 없습니다."))?;
                // `confirming` means the "yes" was already given.
                if step == "approved" {
                    let question = format!("계정 {approver} 의 서버로 등록합니다. 계속할까요?");
                    if !yes(&question)? {
                        registry
                            .call(
                                Method::POST,
                                &confirm_path,
                                Some(&json!({"confirm": false, "approver": approver})),
                            )
                            .await?;
                        clear_pending(pool).await?;
                        println!("취소했습니다. 아무것도 만들어지지 않았습니다.");
                        return Ok(());
                    }
                }
                match registry
                    .call(
                        Method::POST,
                        &confirm_path,
                        Some(&json!({"confirm": true, "approver": approver})),
                    )
                    .await
                {
                    Ok(v) if text(&v, "status").as_deref() == Some("waiting_admin") => {
                        println!("{WAITING_ADMIN}");
                        return Ok(());
                    }
                    Ok(v) => {
                        let server_id = text(&v, "server_id")
                            .ok_or_else(|| local("중앙의 답에 서버 ID가 없습니다."))?;
                        // The secret comes only once: keep it before anything else.
                        if let Some(secret) = text(&v, "client_secret") {
                            files.set_secret(&secret)?;
                        }
                        if files.key(files::NEXT_KEY)?.is_some() && recovering(pool).await? {
                            files.promote_next_key()?;
                        }
                        save_server_id(pool, &server_id, origin).await?;
                        return adopt(pool, files, &server_id, &v).await;
                    }
                    Err(e) if e.code() == "approver_changed" => {
                        println!("확인한 계정이 바뀌었습니다. 다시 읽습니다.");
                    }
                    Err(e) if e.code().starts_with("address_") => {
                        eprintln!("{e}");
                        return Err(local(format!(
                            "중앙이 {origin} 에서 이 서버를 확인하지 못했습니다. 서비스가 켜져 있고 HTTPS 주소로 접속되는지 확인한 뒤 같은 명령을 다시 실행해 주세요."
                        )));
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            Some("waiting_admin") => {
                println!("{WAITING_ADMIN}");
                return Ok(());
            }
            Some("registered") => {
                let server_id = text(&state, "server_id")
                    .ok_or_else(|| local("중앙의 답에 서버 ID가 없습니다."))?;
                if files.key(files::NEXT_KEY)?.is_some() && recovering(pool).await? {
                    files.promote_next_key()?;
                }
                save_server_id(pool, &server_id, origin).await?;
                return adopt(pool, files, &server_id, &state).await;
            }
            Some("declined") => {
                clear_pending(pool).await?;
                return Err(local(
                    "승인 화면에서 거절되었습니다. 아무것도 만들어지지 않았습니다.",
                ));
            }
            Some("expired") => {
                clear_pending(pool).await?;
                return Err(local("15분이 지나 신청이 끝났습니다. 다시 실행해 주세요."));
            }
            _ => {
                return Err(local(
                    "중앙이 알 수 없는 상태를 보냈습니다. SynaLogue를 업데이트해 주세요.",
                ));
            }
        }
    }
}

const WAITING_ADMIN: &str = "중앙 관리자의 승인을 기다립니다. 승인된 뒤 `synalogue central recover-key` 를 다시 실행해 마무리하세요.";

async fn recovering(pool: &PgPool) -> Result<bool, Trouble> {
    Ok(settings(pool).await?.pending_purpose.as_deref() == Some("recover"))
}

async fn save_server_id(pool: &PgPool, id: &str, origin: &str) -> Result<(), Trouble> {
    sqlx::query(
        "UPDATE app.central_settings SET server_id=$1, origin=$2, registration_id=NULL,
                pending_purpose='register', ended=false, ends_at=NULL, state_reason=NULL,
                server_state=coalesce(server_state,'pending')",
    )
    .bind(id)
    .bind(origin)
    .execute(pool)
    .await?;
    Ok(())
}

/// The server exists at the registry; fetch what is still missing and turn
/// central sign-in on. Safe to run again after an interruption.
async fn adopt(pool: &PgPool, files: &Files, id: &str, answer: &Value) -> Result<(), Trouble> {
    let s = settings(pool).await?;
    let registry = server::client(&s, files)?;
    if text(answer, "client_secret").is_none() {
        // Lost or never received (a recovery): the old one stops working.
        server::new_secret(&registry, files).await?;
    }
    server::refresh(pool, &registry).await?;
    // One statement, so an interruption cannot leave it half done. MIG-1: the
    // owner becomes first administrator only if there is none. MIG-2/3: a
    // server with users enters the transition; an empty one is central only.
    sqlx::query(
        "UPDATE app.central_settings SET
            first_admin_sub = CASE WHEN EXISTS(SELECT 1 FROM app.user_profiles p JOIN app.users u ON u.id=p.user_id
                                                WHERE p.operator AND u.state<>'deleted')
                                   THEN NULL ELSE owner_sub END,
            login_mode = CASE WHEN coalesce(login_mode,'local') <> 'local' THEN login_mode
                              WHEN EXISTS(SELECT 1 FROM app.users WHERE state<>'deleted') THEN 'transition'
                              ELSE 'central' END,
            pending_purpose = NULL, pending_origin = NULL, pending_expires_at = NULL",
    )
    .execute(pool)
    .await?;
    println!("\n등록했습니다. 서버 ID: {id}\n");
    status(pool, files).await
}

async fn status(pool: &PgPool, files: &Files) -> Result<(), Trouble> {
    let s = settings(pool).await?;
    let mode = match s.mode() {
        "central" => "central (SynaLogue 계정만)",
        "transition" => "transition (기존 로그인 + SynaLogue 계정, 새 가입은 SynaLogue 계정만)",
        _ => "local (기존 로그인)",
    };
    println!("로그인 방식: {mode}");
    let Some(id) = &s.server_id else {
        println!("중앙 등록: 안 함. `synalogue central register` 로 시작합니다.");
        if s.pending_live == Some(true) {
            println!("진행 중인 등록이 있습니다. 같은 명령으로 이어서 진행할 수 있습니다.");
        }
        return Ok(());
    };
    let state = match s.server_state.as_deref() {
        Some("pending") => "승인 대기 (서버 주인만 로그인 가능, 초대·목록 공개 불가)",
        Some("active") => "사용 중",
        Some("suspended") => "정지",
        Some("rejected") => "거절",
        Some("removed") => "해제됨",
        _ => "확인 전",
    };
    println!("서버 ID: {id}");
    println!("중앙: {}", s.registry_url.as_deref().unwrap_or("-"));
    println!("주소: {}", s.origin.as_deref().unwrap_or("-"));
    println!("이름: {}", s.name.as_deref().unwrap_or("-"));
    if let Some(review) = &s.pending_review {
        println!("  (관리자 확인 대기 중인 새 이름·소개: {review})");
    }
    println!("상태: {state}");
    if let Some(reason) = &s.state_reason {
        println!("  사유: {reason}");
    }
    if let Some(end) = s.ends_epoch {
        let left = (end - now()) / 3600;
        if s.ended || end <= now() {
            println!(
                "  이용이 종료되었습니다. `synalogue central export <폴더>` 로 자료를 내보낼 수 있습니다."
            );
        } else {
            println!(
                "  약 {}일 {}시간 뒤 이용이 종료됩니다.",
                left / 24,
                left % 24
            );
        }
    }
    println!("목록 공개: {}", if s.listed { "공개" } else { "비공개" });
    if let Some(hidden) = &s.hidden_reason {
        println!("  중앙 관리자가 목록에서 숨겼습니다: {hidden}");
    }
    println!("주인 계정: {}", s.owner_username.as_deref().unwrap_or("-"));
    match s.last_ok_epoch {
        Some(at) => println!("마지막 확인 성공: {}분 전", (now() - at) / 60),
        None => println!("마지막 확인 성공: 없음"),
    }
    if let Some(error) = &s.last_error {
        println!("  마지막 확인 실패: {error}");
    }
    let (linked, unlinked): (i64, i64) = sqlx::query_as(
        "SELECT count(c.user_id), count(*) FILTER (WHERE c.user_id IS NULL)
           FROM app.users u LEFT JOIN app.central_accounts c ON c.user_id=u.id
          WHERE u.state<>'deleted'",
    )
    .fetch_one(pool)
    .await?;
    println!("사용자: 연결됨 {linked}명, 연결 안 됨 {unlinked}명");
    for (name, file) in [("개인 키", files::KEY), ("로그인 비밀 값", files::SECRET)] {
        if !files.dir().join(file).is_file() {
            println!("주의: {name} 파일이 없습니다 ({}).", files.dir().display());
        }
    }
    let admins: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT p.user_id, p.username FROM app.user_profiles p JOIN app.users u ON u.id=p.user_id
          WHERE p.operator AND u.state<>'deleted'",
    )
    .fetch_all(pool)
    .await?;
    if admins.is_empty() {
        println!("관리자: 아직 없음 (주인 계정이 처음 로그인하면 관리자가 됩니다).");
    }
    for (id, username) in admins {
        let var = format!("SYNALOGUE_TOTP_{}", id.simple());
        if std::env::var(&var).is_err() {
            println!(
                "관리자 {username}: 운영 화면을 쓰려면 app.env 에 {var}=<Base32 비밀 값> 을 추가하고 서비스를 다시 시작하세요."
            );
        }
    }
    Ok(())
}

async fn set_mode(pool: &PgPool, mode: &str) -> Result<(), Trouble> {
    let s = settings(pool).await?;
    let mut tx = pool.begin().await?;
    // No account may appear or disappear between the checks and the change.
    sqlx::query("SELECT id FROM app.central_settings FOR UPDATE")
        .execute(&mut *tx)
        .await?;
    match mode {
        "local" => {
            if matches!(s.server_state.as_deref(), Some("suspended" | "rejected")) {
                return Err(local(
                    "정지되었거나 거절된 서버는 기존 로그인으로 되돌릴 수 없습니다.",
                ));
            }
            let without: Vec<String> = sqlx::query_scalar(
                "SELECT p.username FROM app.users u JOIN app.user_profiles p ON p.user_id=u.id
                  WHERE u.state='active' AND u.password_hash IS NULL
                    AND NOT EXISTS(SELECT 1 FROM app.oauth_identities o WHERE o.user_id=u.id)",
            )
            .fetch_all(&mut *tx)
            .await?;
            if !without.is_empty() {
                return Err(local(format!(
                    "기존 로그인 수단이 없는 사용자가 있어 바꿀 수 없습니다: {}",
                    without.join(", ")
                )));
            }
        }
        "transition" | "central" => {
            if s.server_id.is_none() {
                return Err(local("먼저 `synalogue central register` 로 등록해 주세요."));
            }
            if mode == "central" {
                // MIG-7.
                let unlinked: Vec<String> = sqlx::query_scalar(
                    "SELECT p.username FROM app.users u JOIN app.user_profiles p ON p.user_id=u.id
                      WHERE u.state<>'deleted'
                        AND NOT EXISTS(SELECT 1 FROM app.central_accounts c WHERE c.user_id=u.id)",
                )
                .fetch_all(&mut *tx)
                .await?;
                if !unlinked.is_empty() {
                    return Err(local(format!(
                        "중앙 계정을 연결하지 않은 사용자가 {}명 있어 바꿀 수 없습니다: {}",
                        unlinked.len(),
                        unlinked.join(", ")
                    )));
                }
                let admin: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM app.user_profiles p
                       JOIN app.users u ON u.id=p.user_id
                       JOIN app.central_accounts c ON c.user_id=u.id
                      WHERE p.operator AND u.state='active' AND c.state='active'
                        AND NOT EXISTS(SELECT 1 FROM app.central_bans b WHERE b.sub=c.sub))",
                )
                .fetch_one(&mut *tx)
                .await?;
                if !admin {
                    return Err(local("중앙 계정을 연결한 관리자가 없어 바꿀 수 없습니다."));
                }
            }
        }
        _ => return Err(local("방식은 local, transition, central 중 하나입니다.")),
    }
    sqlx::query("UPDATE app.central_settings SET login_mode=$1")
        .bind(mode)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    println!("로그인 방식을 {mode} 로 바꿨습니다.");
    Ok(())
}

async fn address(pool: &PgPool, files: &Files, raw: &str) -> Result<(), Trouble> {
    let origin = check_origin(raw)?;
    let s = settings(pool).await?;
    let registry = server::client(&s, files)?;
    let url = s.registry_url.clone().unwrap_or_default();
    set_pending(pool, "address", &url, &origin, 24 * 60).await?;
    match registry
        .call(
            Method::PATCH,
            "/v1/servers/self",
            Some(&json!({ "origin": origin })),
        )
        .await
    {
        Ok(v) => {
            server::apply_server(pool, &v).await?;
            clear_pending(pool).await?;
            println!(
                "주소를 {origin} 으로 바꿨습니다.\napp.env 의 SYNALOGUE_PUBLIC_ORIGIN 도 같은 값으로 고친 뒤 서비스를 다시 시작하세요."
            );
            Ok(())
        }
        // The registry finishes it later and will ask for the proof again.
        Err(e) if e.code() == "unavailable" => Err(local(format!(
            "{e} 중앙이 나중에 자동으로 마저 바꿉니다. `synalogue central status` 로 확인하세요."
        ))),
        Err(e) => {
            clear_pending(pool).await?;
            Err(e.into())
        }
    }
}

async fn rotate_key(pool: &PgPool, files: &Files) -> Result<(), Trouble> {
    let s = settings(pool).await?;
    let registry = server::client(&s, files)?;
    let (url, id) = (
        s.registry_url.clone().unwrap_or_default(),
        s.server_id.clone().unwrap_or_default(),
    );
    // A previous run may have changed the key and lost the answer.
    if let Some(next) = files.key(files::NEXT_KEY)? {
        let with_next = Registry::new(&url, Some(&id), next);
        if server::refresh(pool, &with_next).await.is_ok() {
            files.promote_next_key()?;
            println!("서버 키를 교체했습니다.");
            return Ok(());
        }
    }
    let current = files
        .key(files::KEY)?
        .ok_or_else(|| local("개인 키 파일이 없습니다."))?;
    let next = files.key_or_new(files::NEXT_KEY)?;
    let (old_signature, new_signature) = sign::rotation_signatures(&id, &current, &next);
    let body = json!({
        "new_public_key": sign::public_key(&next),
        "old_signature": old_signature,
        "new_signature": new_signature,
    });
    match registry
        .call(Method::POST, "/v1/servers/self/keys", Some(&body))
        .await
    {
        Ok(v) => {
            files.promote_next_key()?;
            server::apply_server(pool, &v).await?;
            println!("서버 키를 교체했습니다.");
            Ok(())
        }
        Err(e) => {
            if e.code() == "key_in_use" {
                files.remove(files::NEXT_KEY)?;
            }
            Err(e.into())
        }
    }
}

async fn recover_key(
    pool: &PgPool,
    files: &Files,
    args: &Args,
    id: Option<&str>,
) -> Result<(), Trouble> {
    let s = settings(pool).await?;
    let id = id
        .map(str::to_string)
        .or_else(|| s.server_id.clone())
        .ok_or_else(|| local("서버 ID를 붙여 주세요: synalogue central recover-key <ID>"))?;
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        || id.len() != 10
    {
        return Err(local("서버 ID는 소문자와 숫자 10자입니다."));
    }
    let url = registry_url(&s, args)?;
    let origin = server_origin(&s, args)?;
    // The current key may work after all, or an approved recovery may only
    // need finishing.
    if let Some(key) = files.key(files::KEY)? {
        let registry = Registry::new(&url, Some(&id), key);
        match registry.call(Method::GET, "/v1/servers/self", None).await {
            Ok(_) => {
                set_pending(pool, "register", &url, &origin, 20).await?;
                save_server_id(pool, &id, &origin).await?;
                return adopt(pool, files, &id, &Value::Null).await;
            }
            Err(Failure::Refused { .. }) => {}
            Err(e) => return Err(e.into()),
        }
    }
    let name = args
        .name
        .clone()
        .or_else(|| s.name.clone())
        .unwrap_or_else(|| "recovery".into());
    let key = files.key_or_new(files::NEXT_KEY)?;
    set_pending(pool, "recover", &url, &origin, 24 * 60).await?;
    let registry = Registry::new(&url, None, key.clone());
    let body = json!({
        "public_key": sign::public_key(&key),
        "origin": origin,
        "name": name,
        "recover_server_id": id,
    });
    let v = registry
        .call(Method::POST, "/v1/registrations", Some(&body))
        .await?;
    if text(&v, "status").as_deref() == Some("registered") {
        files.promote_next_key()?;
        save_server_id(pool, &id, &origin).await?;
        return adopt(pool, files, &id, &v).await;
    }
    finish_registration(pool, files, &registry, &origin, &v).await
}

async fn unregister(pool: &PgPool, files: &Files) -> Result<(), Trouble> {
    let s = settings(pool).await?;
    let registry = server::client(&s, files)?;
    println!("중앙 등록을 해제하면 되돌릴 수 없고 서버 ID는 다시 쓸 수 없습니다.");
    println!("문서와 계정은 지워지지 않습니다.");
    if !yes("해제할까요?")? {
        println!("취소했습니다.");
        return Ok(());
    }
    registry
        .call(Method::DELETE, "/v1/servers/self", None)
        .await?;
    sqlx::query(
        "UPDATE app.central_settings SET server_state='removed', ended=true, ends_at=now(),
                state_reason=NULL",
    )
    .execute(pool)
    .await?;
    clear_pending(pool).await?;
    files.remove(files::KEY)?;
    files.remove(files::NEXT_KEY)?;
    files.remove(files::SECRET)?;
    println!(
        "해제했습니다. 기존 로그인으로 돌아가려면 `synalogue central mode local` 을 실행하세요."
    );
    Ok(())
}

async fn user_by_name(
    tx: &mut sqlx::PgConnection,
    username: &str,
) -> Result<(Uuid, String), Trouble> {
    sqlx::query_as(
        "SELECT u.id, u.state FROM app.users u JOIN app.user_profiles p ON p.user_id=u.id
          WHERE lower(p.username)=lower($1) AND u.state<>'deleted'",
    )
    .bind(username)
    .fetch_optional(tx)
    .await?
    .ok_or_else(|| local(format!("사용자 {username} 을(를) 찾을 수 없습니다.")))
}

async fn audit(tx: &mut sqlx::PgConnection, action: &str, user: Uuid) -> Result<(), Trouble> {
    sqlx::query("INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,$2,$1)")
        .bind(user)
        .bind(action)
        .execute(tx)
        .await?;
    Ok(())
}

async fn emergency_link(pool: &PgPool, username: &str) -> Result<(), Trouble> {
    let s = settings(pool).await?;
    let mut tx = pool.begin().await?;
    let (user, state) = user_by_name(&mut tx, username).await?;
    if state != "active" {
        return Err(local("정지된 사용자에게는 만들 수 없습니다."));
    }
    let token = super::registry::random_token();
    sqlx::query("DELETE FROM app.central_emergency_links WHERE user_id=$1")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO app.central_emergency_links(token_hash,user_id,expires_at)
         VALUES($1,$2,now()+interval '10 minutes')",
    )
    .bind(digest(&token))
    .bind(user)
    .execute(&mut *tx)
    .await?;
    audit(&mut tx, "central.emergency_link.create", user).await?;
    tx.commit().await?;
    let origin = std::env::var("SYNALOGUE_PUBLIC_ORIGIN")
        .ok()
        .or(s.origin)
        .unwrap_or_else(|| "http://127.0.0.1:39743".into());
    println!(
        "10분 안에 한 번만 쓸 수 있는 링크입니다. 본인에게만 안전하게 전달하세요.\n\n  {origin}/#emergency={token}\n"
    );
    Ok(())
}

async fn relink(
    pool: &PgPool,
    files: &Files,
    username: &str,
    sub: &str,
    disconnect: bool,
) -> Result<(), Trouble> {
    let sub = Uuid::parse_str(sub.trim())
        .map_err(|_| {
            local("중앙 계정 ID는 8-4-4-4-12 자리의 UUID입니다. 사용자의 화면에 표시됩니다.")
        })?
        .to_string();
    let mut tx = pool.begin().await?;
    let (user, _) = user_by_name(&mut tx, username).await?;
    // MIG-5.
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM app.central_accounts WHERE sub=$1 AND user_id<>$2)",
    )
    .bind(&sub)
    .bind(user)
    .fetch_one(&mut *tx)
    .await?;
    if taken {
        return Err(local(
            "이 중앙 계정은 이미 다른 사용자에게 연결되어 있습니다.",
        ));
    }
    sqlx::query("DELETE FROM app.central_accounts WHERE user_id=$1")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO app.central_accounts(user_id,sub,username,sgen,cgen) VALUES($1,$2,'',0,0)",
    )
    .bind(user)
    .bind(&sub)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM app.auth_sessions WHERE user_id=$1")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    if disconnect {
        sqlx::query("SELECT app.revoke_connections($1)")
            .bind(user)
            .execute(&mut *tx)
            .await?;
    }
    audit(&mut tx, "central.relink", user).await?;
    tx.commit().await?;
    println!("연결했습니다. 이 사용자는 다시 로그인해야 합니다.");
    if let Err(e) = server::poll(pool, files).await {
        println!("중앙 확인은 나중에 자동으로 다시 시도합니다: {e}");
    }
    Ok(())
}

/// A name that is safe as one path component.
fn safe_name(raw: &str) -> String {
    let mut name: String = raw
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    while name.len() > 200 {
        name.pop();
    }
    match name.as_str() {
        "" | "." | ".." => "_".into(),
        _ => name,
    }
}

async fn export(pool: &PgPool, dir: PathBuf) -> Result<(), Trouble> {
    if dir.exists() && std::fs::read_dir(&dir)?.next().is_some() {
        return Err(local("비어 있거나 아직 없는 폴더를 지정해 주세요."));
    }
    let mut folders = std::fs::DirBuilder::new();
    folders.recursive(true).mode(0o700);
    folders.create(&dir)?;
    let items: Vec<(String, Uuid, Vec<String>)> =
        sqlx::query_as("SELECT kind,id,parts FROM app.export_index()")
            .fetch_all(pool)
            .await?;
    let mut count = 0usize;
    for (kind, id, parts) in items {
        let data: Option<Vec<u8>> = sqlx::query_scalar("SELECT app.export_content($1,$2)")
            .bind(&kind)
            .bind(id)
            .fetch_one(pool)
            .await?;
        let Some(data) = data else { continue };
        if data.is_empty()
            && matches!(
                kind.as_str(),
                "channel" | "tasks" | "todos" | "conversation"
            )
        {
            continue;
        }
        let mut path = dir.clone();
        for part in &parts {
            path.push(safe_name(part));
        }
        let parent = path.parent().unwrap_or(&dir).to_path_buf();
        // A file and a folder may share a name; keep both.
        if folders.create(&parent).is_err() {
            path = dir.join("other").join(format!(
                "{id}-{}",
                safe_name(parts.last().map_or("item", String::as_str))
            ));
            folders.create(dir.join("other"))?;
        }
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true).mode(0o600);
        let mut file = match options.open(&path) {
            Ok(file) => file,
            Err(_) => {
                let name = safe_name(parts.last().map_or("item", String::as_str));
                folders.create(dir.join("other"))?;
                options.open(dir.join("other").join(format!("{id}-{name}")))?
            }
        };
        file.write_all(&data)?;
        count += 1;
    }
    println!("{count}개 항목을 {} 에 내보냈습니다.", dir.display());
    println!("이 폴더에는 모든 사용자의 자료가 들어 있습니다. 안전하게 보관하세요.");
    Ok(())
}
