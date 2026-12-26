//! SynaLogue Desktop (Beta) — Pure Rust + GPUI (Discord Phoenix architecture)
//!
//! Connects to either the main SynaLogue server or any self-hosted local/remote node,
//! caches synced history/notes/files in SQLite for full offline viewing, supports
//! Obsidian LiveSync-style local Markdown folder sync, and hosts the local Agent Runner.

use gpui::{
    App, Context, Image, ImageFormat, SharedString, Window, WindowBounds, WindowOptions, div, img,
    prelude::*, px, rgb, size,
};
use gpui_platform::application;
use std::path::PathBuf;
use std::sync::Arc;
use synalogue_client_core::{
    CacheStore, CachedChannel, CachedFile, CachedMessage, CachedNote, CachedServer, ProfileStore,
    ServerKind, SynaClient, SyncStatus, pull_notes_to_folder,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum ViewSection {
    Chat,
    Notes,
    Files,
    Agents,
    Settings,
}

struct SynaDesktopApp {
    config_dir: PathBuf,
    profiles: ProfileStore,
    section: ViewSection,
    online_label: String,
    status_line: String,
    servers: Vec<CachedServer>,
    selected_server_id: Option<String>,
    channels: Vec<CachedChannel>,
    selected_channel_id: Option<String>,
    messages: Vec<CachedMessage>,
    notes: Vec<CachedNote>,
    selected_note_id: Option<String>,
    files: Vec<CachedFile>,
    vault_dir: PathBuf,
    logo: Arc<Image>,
}

impl SynaDesktopApp {
    fn data_dir() -> PathBuf {
        if let Ok(custom) = std::env::var("SYNALOGUE_DESKTOP_DATA") {
            return PathBuf::from(custom);
        }
        #[cfg(target_os = "windows")]
        if let Ok(appdata) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(appdata).join("SynaLogue");
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(".local/share/synalogue-desktop");
        }
        PathBuf::from(".synalogue-desktop")
    }

    fn boot() -> Self {
        let config_dir = Self::data_dir();
        let profiles_path = config_dir.join("profiles.json");
        let profiles = ProfileStore::load_or_default(&profiles_path)
            .unwrap_or_else(|_| ProfileStore::with_defaults());
        let _ = profiles.save(&profiles_path);
        let vault_dir = config_dir.join("vault");

        let mut app = Self {
            config_dir,
            profiles,
            section: ViewSection::Chat,
            online_label: "오프라인 캐시 대기".to_string(),
            status_line: "서버에 연결하거나 오프라인 캐시 기록을 열람할 수 있습니다.".to_string(),
            servers: Vec::new(),
            selected_server_id: None,
            channels: Vec::new(),
            selected_channel_id: None,
            messages: Vec::new(),
            notes: Vec::new(),
            selected_note_id: None,
            files: Vec::new(),
            vault_dir,
            logo: Arc::new(Image::from_bytes(
                ImageFormat::Png,
                include_bytes!("../assets/synalogue-256.png").to_vec(),
            )),
        };
        app.reload_from_cache();
        app
    }

    fn active_cache_path(&self) -> PathBuf {
        let key = self
            .profiles
            .active()
            .map(|p| p.id.to_string())
            .unwrap_or_else(|| "default".to_string());
        self.config_dir.join("cache").join(format!("{key}.sqlite3"))
    }

    fn reload_from_cache(&mut self) {
        let cache_path = self.active_cache_path();
        let Ok(store) = CacheStore::open(&cache_path) else {
            return;
        };
        self.servers = store.list_servers().unwrap_or_default();
        if self.selected_server_id.is_none()
            || !self
                .servers
                .iter()
                .any(|s| Some(&s.id) == self.selected_server_id.as_ref())
        {
            self.selected_server_id = self.servers.first().map(|s| s.id.clone());
        }
        if let Some(ref sid) = self.selected_server_id {
            self.channels = store.list_channels(sid).unwrap_or_default();
            if self.selected_channel_id.is_none()
                || !self
                    .channels
                    .iter()
                    .any(|c| Some(&c.id) == self.selected_channel_id.as_ref())
            {
                self.selected_channel_id = self.channels.first().map(|c| c.id.clone());
            }
            if let Some(ref cid) = self.selected_channel_id {
                self.messages = store.list_messages(cid, 200).unwrap_or_default();
            } else {
                self.messages.clear();
            }
        } else {
            self.channels.clear();
            self.messages.clear();
        }
        self.notes = store.list_notes().unwrap_or_default();
        if self.selected_note_id.is_none() {
            self.selected_note_id = self.notes.first().map(|n| n.id.clone());
        }
        self.files = store.list_cached_files().unwrap_or_default();
    }

    fn sync_now(&mut self) {
        let Some(profile) = self.profiles.active().cloned() else {
            return;
        };
        let cache_path = self.active_cache_path();
        let rt = match tokio::runtime::Runtime::new() {
            Ok(rt) => rt,
            Err(e) => {
                self.status_line = format!("런타임 초기화 오류: {e}");
                return;
            }
        };
        let mut cache = match CacheStore::open(&cache_path) {
            Ok(c) => c,
            Err(e) => {
                self.status_line = format!("로컬 캐시 열기 오류: {e}");
                return;
            }
        };
        let client = match SynaClient::new(&profile.base_url, "SynaLogue Desktop (Windows Beta)") {
            Ok(c) => c,
            Err(e) => {
                self.status_line = format!("클라이언트 오류: {e}");
                return;
            }
        };

        let result = rt.block_on(async {
            if let (Ok(email), Ok(pass)) = (
                std::env::var("SYNALOGUE_EMAIL"),
                std::env::var("SYNALOGUE_PASSWORD"),
            ) {
                let _ = client.login(&email, &pass).await;
            }
            client.sync_all(&mut cache).await
        });

        match result {
            Ok(SyncStatus::OnlineSynced {
                servers,
                channels,
                messages,
                notes,
            }) => {
                self.online_label = "온라인 동기화됨".to_string();
                self.status_line = format!(
                    "동기화 완료: 서버 {servers} · 채널 {channels} · 메시지 {messages} · 문서 {notes}"
                );
                let _ =
                    pull_notes_to_folder(&self.vault_dir, &cache.list_notes().unwrap_or_default());
            }
            Ok(SyncStatus::OfflineCached { reason }) => {
                self.online_label = "오프라인 (로컬 캐시 열람)".to_string();
                self.status_line = format!(
                    "서버 연결 불가 ({reason}) — 로컬에 저장된 과거 대화·문서·파일을 그대로 열람합니다."
                );
            }
            Err(e) => {
                self.online_label = "오프라인 (로컬 캐시 열람)".to_string();
                self.status_line = format!("동기화 실패: {e}");
            }
        }
        self.reload_from_cache();
    }

    fn export_local_vault(&mut self) {
        match pull_notes_to_folder(&self.vault_dir, &self.notes) {
            Ok(rep) => {
                self.status_line = format!(
                    "로컬 볼트({}) 동기화: 기록 {}건 · 변경없음 {}건 · 충돌보존 {}건",
                    self.vault_dir.display(),
                    rep.written,
                    rep.unchanged,
                    rep.conflicts.len()
                );
            }
            Err(e) => {
                self.status_line = format!("로컬 볼트 동기화 오류: {e}");
            }
        }
    }
}

impl Render for SynaDesktopApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let active_profile_name = self
            .profiles
            .active()
            .map(|p| format!("{} ({})", p.name, p.base_url))
            .unwrap_or_else(|| "서버 미선택".to_string());

        let active_profile_id = self.profiles.active().map(|p| p.id);
        let profile_buttons = self.profiles.profiles.clone();
        let nav_items: &[(ViewSection, &str)] = &[
            (ViewSection::Chat, "서버 · 채팅"),
            (ViewSection::Notes, "문서 · 로컬 볼트"),
            (ViewSection::Files, "로컬 저장 파일"),
            (ViewSection::Agents, "로컬 에이전트 러너"),
            (ViewSection::Settings, "사용자 · 노드 설정"),
        ];

        let mut rail = div()
            .w(px(64.0))
            .h_full()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(10.0))
            .py(px(14.0))
            .bg(rgb(0x111827))
            .border_r_1()
            .border_color(rgb(0x1f2937));

        for prof in profile_buttons {
            let pid = prof.id;
            let is_active = Some(pid) == active_profile_id;
            let badge_txt: SharedString = match prof.kind {
                ServerKind::Main => "M".into(),
                ServerKind::SelfHosted => "L".into(),
                ServerKind::CouchDb => "C".into(),
            };
            rail = rail.child(
                div()
                    .id(SharedString::from(format!("prof-{pid}")))
                    .w(px(40.0))
                    .h(px(40.0))
                    .rounded(px(10.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .bg(if is_active {
                        rgb(0x2563eb)
                    } else {
                        rgb(0x1f2937)
                    })
                    .text_color(rgb(0xf9fafb))
                    .child(badge_txt)
                    .on_mouse_down(
                        gpui::MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            this.profiles.active_id = Some(pid);
                            let _ = this.profiles.save(&this.config_dir.join("profiles.json"));
                            this.reload_from_cache();
                            this.status_line = "활성 서버 노드를 전환했습니다.".to_string();
                            cx.notify();
                        }),
                    ),
            );
        }

        let mut sidebar = div()
            .w(px(236.0))
            .h_full()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .p(px(14.0))
            .bg(rgb(0x181f2c))
            .border_r_1()
            .border_color(rgb(0x273244))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(img(self.logo.clone()).w(px(28.0)).h(px(28.0)))
                    .child(
                        div()
                            .text_color(rgb(0xf8fafc))
                            .text_lg()
                            .child("SynaLogue Beta"),
                    ),
            )
            .child(
                div()
                    .text_xs()
                    .text_color(rgb(0x94a3b8))
                    .pb(px(10.0))
                    .child("Rust + GPUI · Offline-First"),
            );

        for &(sec, label) in nav_items {
            let active = self.section == sec;
            sidebar = sidebar.child(
                div()
                    .id(SharedString::from(format!("nav-{label}")))
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(8.0))
                    .cursor_pointer()
                    .bg(if active { rgb(0x2563eb) } else { rgb(0x181f2c) })
                    .text_color(if active { rgb(0xffffff) } else { rgb(0xcbd5e1) })
                    .child(label)
                    .on_mouse_down(
                        gpui::MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            this.section = sec;
                            cx.notify();
                        }),
                    ),
            );
        }

        let main_body = match self.section {
            ViewSection::Chat => {
                let mut col = div().flex().flex_col().gap(px(10.0)).child(
                    div()
                        .text_lg()
                        .text_color(rgb(0xf8fafc))
                        .child(format!("서버 · 채팅 (캐시된 서버 {}개 / 메시지 {}건)", self.servers.len(), self.messages.len())),
                );
                if self.messages.is_empty() {
                    col = col.child(
                        div()
                            .p(px(14.0))
                            .rounded(px(8.0))
                            .bg(rgb(0x1e293b))
                            .text_color(rgb(0x94a3b8))
                            .child("동기화된 채널 메시지가 아직 없습니다. 상단의 '지금 동기화'를 눌러 온라인 서버 데이터를 로컬 SQLite에 저장하면 오프라인에서도 과거 기록을 그대로 열람할 수 있습니다."),
                    );
                } else {
                    for msg in self.messages.iter().take(40) {
                        let header = match &msg.agent_slug {
                            Some(slug) => format!("{} [에이전트 @{}] · {}", msg.author_name, slug, msg.created_at),
                            None => format!("{} · {}", msg.author_name, msg.created_at),
                        };
                        col = col.child(
                            div()
                                .p(px(10.0))
                                .rounded(px(8.0))
                                .bg(rgb(0x1e293b))
                                .flex()
                                .flex_col()
                                .gap(px(4.0))
                                .child(div().text_xs().text_color(rgb(0x93c5fd)).child(header))
                                .child(div().text_color(rgb(0xf1f5f9)).child(msg.body.clone())),
                        );
                    }
                }
                col
            }
            ViewSection::Notes => {
                let mut col = div()
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(
                        div()
                            .text_lg()
                            .text_color(rgb(0xf8fafc))
                            .child(format!("문서 · 로컬 마크다운 볼트 ({}건)", self.notes.len())),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(0x94a3b8))
                            .child(format!("로컬 .md 볼트 경로: {}", self.vault_dir.display())),
                    );
                for note in self.notes.iter().take(30) {
                    let preview: String = note.body.chars().take(180).collect();
                    col = col.child(
                        div()
                            .p(px(12.0))
                            .rounded(px(8.0))
                            .bg(rgb(0x1e293b))
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .child(
                                div()
                                    .text_color(rgb(0xf8fafc))
                                    .child(format!("{} (v{})", note.title, note.version)),
                            )
                            .child(div().text_xs().text_color(rgb(0x94a3b8)).child(preview)),
                    );
                }
                col
            }
            ViewSection::Files => {
                let mut col = div().flex().flex_col().gap(px(10.0)).child(
                    div()
                        .text_lg()
                        .text_color(rgb(0xf8fafc))
                        .child(format!("오프라인 열람 가능 로컬 파일 ({}건)", self.files.len())),
                );
                if self.files.is_empty() {
                    col = col.child(
                        div()
                            .p(px(14.0))
                            .rounded(px(8.0))
                            .bg(rgb(0x1e293b))
                            .text_color(rgb(0x94a3b8))
                            .child("다운로드·캐시된 첨부 파일이 여기 표시되며 오프라인 상태에서도 즉시 열 수 있습니다."),
                    );
                } else {
                    for f in &self.files {
                        col = col.child(
                            div()
                                .p(px(10.0))
                                .rounded(px(8.0))
                                .bg(rgb(0x1e293b))
                                .text_color(rgb(0xe2e8f0))
                                .child(format!("{} ({} bytes) — {}", f.filename, f.size_bytes, f.local_path)),
                        );
                    }
                }
                col
            }
            ViewSection::Agents => div()
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(
                    div()
                        .text_lg()
                        .text_color(rgb(0xf8fafc))
                        .child("로컬 에이전트 자동 호출 러너 (Queue Wake-up)"),
                )
                .child(
                    div()
                        .p(px(14.0))
                        .rounded(px(8.0))
                        .bg(rgb(0x1e293b))
                        .text_color(rgb(0xcbd5e1))
                        .child("이 데스크톱 앱은 synalogue-client-core의 AgentRunnerConfig를 통해 서버의 /api/v1/agent/queue 및 /api/v1/agent/stream을 수신하고, 1:1 인계나 @멘션이 도착하면 로컬 CLI 에이전트(agy, Codex, Claude Code 등)를 자동 깨우고 회전 Refresh 토큰을 안전하게 갱신합니다."),
                ),
            ViewSection::Settings => div()
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(
                    div()
                        .text_lg()
                        .text_color(rgb(0xf8fafc))
                        .child("사용자 · 분산 서버 노드 설정"),
                )
                .child(
                    div()
                        .p(px(14.0))
                        .rounded(px(8.0))
                        .bg(rgb(0x1e293b))
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .text_color(rgb(0xcbd5e1))
                        .child(format!("현재 활성 노드: {active_profile_name}"))
                        .child(format!("프로필·캐시 저장 경로: {}", self.config_dir.display()))
                        .child("웹(https://synalogue.pyochang.online/#설정)과 동일한 서버 DB 사용자 설정(프로필·테마·밀도·활성 세션)을 공유하며, 메인 서버 또는 본인 PC에서 셀프호스팅하는 로컬 노드로 자유롭게 전환할 수 있습니다."),
                ),
        };

        let topbar = div()
            .w_full()
            .px(px(18.0))
            .py(px(10.0))
            .flex()
            .items_center()
            .justify_between()
            .bg(rgb(0x0f172a))
            .border_b_1()
            .border_color(rgb(0x1e293b))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(div().text_color(rgb(0xf8fafc)).child(active_profile_name))
                    .child(
                        div()
                            .px(px(8.0))
                            .py(px(2.0))
                            .rounded(px(999.0))
                            .bg(rgb(0x1e3a8a))
                            .text_xs()
                            .text_color(rgb(0xbfdbfe))
                            .child(self.online_label.clone()),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .id("btn-sync-now")
                            .px(px(12.0))
                            .py(px(6.0))
                            .rounded(px(6.0))
                            .bg(rgb(0x2563eb))
                            .text_color(rgb(0xffffff))
                            .text_xs()
                            .cursor_pointer()
                            .child("지금 동기화")
                            .on_mouse_down(
                                gpui::MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.sync_now();
                                    cx.notify();
                                }),
                            ),
                    )
                    .child(
                        div()
                            .id("btn-vault-sync")
                            .px(px(12.0))
                            .py(px(6.0))
                            .rounded(px(6.0))
                            .bg(rgb(0x334155))
                            .text_color(rgb(0xf8fafc))
                            .text_xs()
                            .cursor_pointer()
                            .child("로컬 .md 볼트 동기화")
                            .on_mouse_down(
                                gpui::MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.export_local_vault();
                                    cx.notify();
                                }),
                            ),
                    ),
            );

        div()
            .size_full()
            .flex()
            .bg(rgb(0x0b1120))
            .text_color(rgb(0xe2e8f0))
            .child(rail)
            .child(sidebar)
            .child(
                div()
                    .flex_1()
                    .h_full()
                    .flex()
                    .flex_col()
                    .child(topbar)
                    .child(div().flex_1().p(px(20.0)).child(main_body))
                    .child(
                        div()
                            .px(px(18.0))
                            .py(px(8.0))
                            .bg(rgb(0x0f172a))
                            .border_t_1()
                            .border_color(rgb(0x1e293b))
                            .text_xs()
                            .text_color(rgb(0x94a3b8))
                            .child(self.status_line.clone()),
                    ),
            )
    }
}

fn main() {
    application().run(|cx: &mut App| {
        let bounds = gpui::Bounds::centered(None, size(px(1280.0), px(820.0)), cx);
        let opts = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            ..WindowOptions::default()
        };
        cx.open_window(opts, |_window, cx| cx.new(|_| SynaDesktopApp::boot()))
            .detach();
    });
}
