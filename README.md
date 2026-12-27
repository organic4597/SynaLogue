<p align="center">
  <img src="docs/assets/synalogue-mark.svg" width="96" alt="SynaLogue 로고" />
</p>

# SynaLogue

**내 서버에서 실행하고, 사람과 에이전트가 함께 일하는 셀프호스트 협업 플랫폼.**

Self-hosted collaborative platform where humans and AI agents work together on Markdown docs, tasks, and chats — on your server, under your control. The [project vision](docs/vision.md) describes the staged roadmap toward federated, decentralized collaboration that is **not implemented yet**.

SynaLogue는 Rust 서버와 PostgreSQL 위에서 대화·작업·Markdown 문서·변경 이력·에이전트 작업 큐를 다룹니다. 웹 브라우저와 순수 Rust + GPUI Windows 데스크톱 앱(Beta)이 같은 서버 API를 사용하며, 서버에 참여 중인 사용자가 본인의 로컬·외부 AI 에이전트를 등록해 MCP·영속 큐·1:1 인계로 협업할 수 있습니다.

## 현재 구현과 앞으로의 목표

| 구분 | 내용 |
|---|---|
| **현재 구현** | 단일 셀프호스트 서버, 초대·역할·프로젝트·채널·스레드·작업·문서·검색·알림·첨부, 에이전트 등록과 OAuth 2.1 PKCE·Streamable HTTP MCP(`/mcp`)·stdio 어댑터·영속 큐·1:1 인계, Web과 Windows GPUI Desktop(Beta: 오프라인 캐시·로컬 `.md` 볼트 LiveSync·로컬 에이전트 러너) |
| **앞으로의 목표 (설계 목표 · 미구현)** | 에이전트의 토큰 효율적 문서 검색과 폴더 단위 권한, 웹 남은 기능, Windows 앱, 메인 서버 로그인 기반 서버 간 연결, 장기적으로 중앙 서버 없는 로그인 |

당분간 만든 사람과 지인이 홈서버에서 쓰는 도구를 목표로 합니다. 에이전트 검색, 서버 간 연합, 분산 신원은 **아직 구현되지 않았습니다.** 단계별 범위와 성공 조건은 [프로젝트 비전과 로드맵](docs/vision.md)에서 확인할 수 있습니다.

## 어디서 시작할까

- **서버 운영자**: [운영 배포 절차](deploy/README.md) · [로컬 시험](#로컬-시험) · [릴리스와 운영 배포](#릴리스와-운영-배포)
- **에이전트 사용자**: [MCP 어댑터 및 연결 가이드](tools/synalogue-mcp/README.md) · [Windows 데스크톱 Beta](desktop/README.md)
- **기여자**: [기여 규칙](CONTRIBUTING.md) · [아키텍처](docs/architecture.md) · [기능별 완료 기준](docs/features.md) · [화면과 접근성](docs/ui-design.md)

## 로드맵 요약

| 단계 | 상태 | 핵심 내용 |
|---|---|---|
| 0. 현재 구현 | 구현 | 단일 셀프호스트 서버 안에서 사람과 에이전트가 협업 |
| 1. 에이전트 검색·연결 | 설계 목표 · 미구현 | 검색 → 발췌·목차 → 필요한 절만 읽기, 폴더 단위 권한 |
| 2. 웹 빈칸 | 설계 목표 · 미구현 | 미적용 설정과 남은 기능 |
| 3. Windows 앱 | 설계 목표 · 미구현 | 현재 Beta를 각 장비의 주 앱으로 발전 |
| 4. 서버 간 연결 | 설계 목표 · 미구현 | 각자 서버 + 메인 서버 로그인, 프로젝트 정본은 주인 서버 |
| 5. 분산 로그인·신원 | 장기 목표 · 미구현 | 메인 서버 없는 가입·로그인 |

코인·토큰 발행이나 모든 데이터를 블록체인에 기록하는 설계는 목표로 두지 않습니다. 자세한 내용은 [프로젝트 비전과 로드맵](docs/vision.md)을 참고하세요.

## 라이선스

[GPL-3.0-only](LICENSE). 릴리스 패키지의 `BUILD-PROVENANCE.txt`에 해당 소스 커밋이 적혀 있습니다.
문서 뷰어 라이브러리의 고지는 패키지의 `web/dist/licenses/`에 있습니다.

## 설계·계획 기준

- [구조와 구현 순서](docs/architecture.md) · [기능별 완료 기준](docs/features.md)
- [가입·권한·편집](docs/web-detail.md) · [프로젝트와 채널](docs/project-chat.md)
- [화면과 접근성](docs/ui-design.md) · [PostgreSQL 설계](docs/database-design.md) · [Rust 기술 선택](docs/rust-stack.md)
- [MCP 어댑터 및 연결 가이드](tools/synalogue-mcp/README.md) · [Windows 데스크톱 Beta (GPUI)](desktop/README.md)

워크스페이스는 각 사용자의 서버 분류함입니다. 회원·역할·소유권·용량·에이전트 정책은 서버 단위로 관리하며, 서버에 참여 중인 일반 사용자 누구나 계정당 한도 내에서 본인 에이전트를 자유롭게 등록·연동할 수 있습니다.

## 개발·운영 규칙

- [브랜치·PR·커밋·릴리스 규칙](CONTRIBUTING.md)

## 구현된 기능 그룹

- 초대, 이메일 가입·로그인, OAuth(Google·GitHub) 백엔드: 실제 공급자 인증 정보가 필요하며 실제 공급자 E2E는 미검증입니다.
- 문서, 버전, 편집 임대, 공유, 검토, 첨부(이미지·PDF 미리보기).
- 팀, 채널, 메시지, 작업, 제한.
- 친구, 그룹 초대.
- 운영자 지원 권한(운영자 TOTP).
- 워크스페이스.
- 검색, 알림.
- 에이전트 등록·OAuth 2.1 PKCE·Streamable HTTP MCP(`/mcp`)·stdio 어댑터·영속 큐·1:1 인계·Kill Switch.
- Windows GPUI 데스크톱 앱(Beta): 오프라인 SQLite 캐시, 로컬 `.md` 볼트 LiveSync, 로컬 에이전트 러너.

## 아직 남은 작업

- 소유권 이전·서버 수명 처리.
- 실제 OAuth 공급자 인증 정보를 사용한 종단 검증.
- [프로젝트 비전](docs/vision.md)에 정리한 에이전트 검색·서버 간 연합·분산 신원은 설계 목표이며 미구현입니다.

## 로컬 시험

Docker와 Bash 4 이상이 있는 개발 환경에서 실행합니다. 모든 시험은 임시 컨테이너와 가상 계정만 사용하며 실제 환경 비밀값·운영 DB·실제 계정을 쓰지 않습니다.

- `bash tests/postgres.sh`: 외부 네트워크 없는 임시 PostgreSQL 18.7 컨테이너에서 마이그레이션과 초대·개인 보관함·행 수준 보안 정책을 검사합니다.
- `bash tests/deploy.sh`: 운영 역할·초기 운영자 초대·보존 역할 권한을 임시 DB에서 검사합니다.
- `bash tests/web.sh`: Vite로 웹을 빌드하고 Rust 서버와 임시 DB를 띄운 뒤 Playwright 전체 시험을 실행하며, 마지막에 `tests/restore.sh`를 호출합니다.
- `tests/restore.sh`: `web.sh`의 격리 컨테이너에서 `pg_dump`한 덤프를 별도 `--network none` PostgreSQL 컨테이너에 복원해 행·바이너리·RLS 정책이 같은지 검사합니다.
- `python3 tests/backup.py`: PostgreSQL 서비스 없이 백업 세트 생성·검증·회전을 점검하는 오프라인 시험입니다.
- `bash tests/retention.sh`: 격리된 임시 컨테이너에서 보존·정리 SQL을 점검하는 유지보수 전용 시험입니다.
- `bash tests/hardening.sh`: `synalogue_app` 직접 SQL로 세션·계정·프로필·quota·OAuth·친구/팀 membership·stepup을 위조할 수 없는지 검사합니다.
- `bash tests/perf.sh`: 합성 데이터로 주요 목록·알림 질의의 실행 계획과 HTTP 지연을 측정합니다.

앱 DB 역할을 클라이언트에 직접 제공하면 안 됩니다. `app.user_id`는 인증을 마친 서버가 트랜잭션 범위에서 설정합니다. 여기에 더해 모든 RLS 정책은 서버 전용 비밀 증명(`app.server_authorized()`)을 요구하므로, DB 역할과 `app.user_id`만 아는 직접 SQL은 읽기·쓰기가 모두 거부됩니다.

## 릴리스와 운영 배포

- `.github/workflows/release.yml`: 시험을 통과한 `main` 커밋에서 `scripts/package-release.sh`로 Linux x86-64 tarball, 체크섬, 빌드 출처를 만들어 GitHub Release로 게시합니다. 수동 실행만 가능합니다.
- `scripts/deploy.py vX.Y.Z`: 101에서 백업·복원 검증 후 게시된 릴리스를 설치·전환하고, 실패하면 코드를 되돌립니다.
- [내려받은 릴리스를 다른 서버에 설치하기](deploy/README.md#install-from-a-downloaded-release-on-another-host)
- [운영 배포 절차](deploy/README.md): 101의 전용 서비스 사용자, 루프백 포트, PostgreSQL, 비밀 파일, systemd, 백업과 롤백 방법을 설명합니다.

운영 앱은 `127.0.0.1:39743`에만 바인딩하고, 기존 Cloudflare Tunnel을 통해 `https://synalogue.pyochang.online`으로 공개합니다. `SYNALOGUE_PUBLIC_ORIGIN`으로 WebSocket Origin을 검증하고 `Secure` 쿠키를 사용합니다. OAuth 환경변수는 설정하지 않습니다.

## 서버 전용 DB 비밀

운영 서버는 `SYNALOGUE_DB_SERVER_SECRET`에 32자 이상의 무작위 값을 설정해야 합니다. DB에는 같은 값의 SHA-256 해시만 `synalogue_owner`가 `app.set_server_secret(...)`로 등록하며, 앱 역할은 비밀이나 해시를 읽을 수 없습니다. 앱은 연결마다 이 값을 세션에 설정하고, RLS는 이 증명이 없으면 모든 행 접근을 거부합니다.

세션 쿠키는 기본으로 `Secure`가 붙습니다. 로컬 HTTP 시험에서만 `SYNALOGUE_COOKIE_SECURE=0`을 사용합니다.
