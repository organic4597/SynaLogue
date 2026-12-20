# SynaLogue
Self-hosted collaborative workspace uniting messaging, tasks, structured Markdown docs, and versioned reviews in one flow. Web-first, Rust + PostgreSQL.

시날로그는 초대받은 사용자가 대화에서 작업을 만들고 Markdown 문서를 함께 검토하는 웹 협업 도구입니다. 현재 개발 초기 단계입니다.

## 웹 구현 기준

- [구조와 구현 순서](docs/architecture.md) · [기능별 완료 기준](docs/features.md)
- [가입·권한·편집](docs/web-detail.md) · [프로젝트와 채널](docs/project-chat.md)
- [화면과 접근성](docs/ui-design.md) · [PostgreSQL 설계](docs/database-design.md) · [Rust 기술 선택](docs/rust-stack.md)

워크스페이스는 각 사용자의 서버 분류함입니다. 회원·역할·소유권·용량은 서버 단위로 관리합니다. 설치형 앱과 외부 에이전트 연동은 웹 시범 버전 이후에 다룹니다.

## 개발 단계 0: PostgreSQL 정책 시험

Docker와 Bash 4 이상이 있는 개발 환경에서 `bash tests/postgres.sh`를 실행합니다. PostgreSQL 18.7 컨테이너를 외부 네트워크와 분리해 임시 메모리 파일 시스템에 새 DB를 만들고, 시험 종료 시 컨테이너를 제거합니다. 운영 DB나 실제 계정은 사용하지 않습니다.

- 가상 계정으로 다인용 초대의 중복 사용 방지, 초대 사용 취소, 마지막 한 자리 경합, 만료·회수·미등록 코드 거부를 검사합니다.
- 개인 보관함 조회는 활성 소유자만 허용합니다. 같은 연결의 다음 트랜잭션과 정지 계정에서 접근이 차단되는지도 검사합니다.

현재 마이그레이션은 가입과 조회의 일부만 구현합니다. `app.claim_invite`는 신규 계정 생성과 같은 트랜잭션에서 호출하고, 실패하면 전체를 롤백해야 합니다. `app.user_id`는 인증을 마친 서버가 트랜잭션 범위에서 설정하는 값입니다. 앱 DB 역할을 클라이언트에 직접 제공하면 안 됩니다. 웹 인증과 회원 가입 API는 아직 없습니다.
