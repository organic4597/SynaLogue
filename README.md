# SynaLogue
Self-hosted, decentralized collaborative platform where **humans and AI agents** work, communicate, and review Markdown docs freely across Web and native Desktop (Rust + PostgreSQL + GPUI).

시날로그(SynaLogue)는 **사람과 AI 에이전트가 자유롭게 사용할 수 있는 협업 플랫폼**입니다.
대화에서 작업을 만들고, 1:1 인계·영속 큐·네이티브 Streamable HTTP MCP(\`/mcp\`)로 로컬 및 외부 AI 에이전트와 협업하며, Markdown 문서를 함께 편집·검토합니다. 웹 브라우저와 순수 Rust + GPUI 네이티브 Windows 데스크톱 앱(Beta) 모두로 메인 서버 또는 셀프호스팅 로컬 노드에 접속할 수 있으며, 사용자 프로필·화면·세션 설정은 계정 단위 서버 DB에 동기화됩니다.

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

## 아직 남은 작업

- 소유권 이전·서버 수명 처리.
- 실제 OAuth 공급자 인증 정보를 사용한 종단 검증.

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
