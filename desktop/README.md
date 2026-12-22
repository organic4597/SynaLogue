# SynaLogue Desktop (Beta — Pure Rust + GPUI)

SynaLogue의 공식 데스크톱 앱 베타 워크스페이스입니다. Discord Phoenix와 동일한 **순수 Rust + GPUI(GPU 가속 네이티브 UI)** 아키텍처를 사용하며, 웹 버전과 완전히 동일한 SynaLogue 서버 API/MCP 규격을 사용합니다.

## 핵심 설계 원칙
- **분산형 셀프호스팅 우선**: 메인 서버(`https://synalogue.pyochang.online`)뿐 아니라 각 사용자가 본인 PC/서버에 직접 띄운 로컬 노드(`http://127.0.0.1:39743` 등)를 자유롭게 등록·전환할 수 있습니다.
- **로컬 작업공간 자유 설정**: 향후 데스크톱 앱에서 로컬 작업공간을 정식 지원할 때, 사용자는 로컬 저장 경로(볼트 폴더)·폴더 구조·화면 레이아웃/테마/단축키·동기화 범위(로컬 전용 vs 서버 연동)를 중앙 강제 없이 자유롭게 설정할 수 있어야 합니다.
- **오프라인 열람 (Offline-First SQLite + 로컬 `.md` 볼트)**: 온라인 시 동기화된 과거 채널/메시지/문서/로컬 저장 파일은 오프라인 상태에서도 그대로 열람·편집할 수 있으며, 오프라인 수정본은 충돌 보존(`.conflict-vN.md`) 규칙으로 안전하게 유지됩니다.
- **로컬 에이전트 자동 호출 러너**: `synalogue-client-core::agent_runner`가 서버의 영속 큐(`/api/v1/agent/queue`)를 수신해 로컬 CLI 에이전트를 깨우고 회전 Refresh 토큰을 자동 갱신합니다.
- **UI/UX 분리**: 웹 디자인과 기능이 완전히 안정화될 때까지 기본 베타 UI/UX를 유지하면서 `synalogue-client-core` 코어 기능을 먼저 고도화하고, 웹 디자인 확정 후 GPUI UI를 1:1로 정교화합니다.

## 빌드 및 테스트
```bash
# 1. 순수 Rust 코어 단위 테스트 (Linux / Windows 공통)
cargo test --manifest-path desktop/Cargo.toml -p synalogue-client-core

# 2. Windows GPUI 베타 앱 릴리스 빌드 (Windows 환경 또는 GitHub Actions windows-latest)
cargo build --release --manifest-path desktop/Cargo.toml -p synalogue-desktop
```
