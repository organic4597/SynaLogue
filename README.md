# SynaLogue
Self-hosted collaborative workspace uniting messaging, tasks, structured Markdown docs, and versioned reviews in one flow. Web-first, Rust + PostgreSQL.

시날로그는 초대받은 사용자가 대화에서 작업을 만들고 Markdown 문서를 함께 검토하는 웹 협업 도구입니다. 현재 개발 초기 단계입니다.

## 웹 구현 기준

- [구조와 구현 순서](docs/architecture.md) · [기능별 완료 기준](docs/features.md)
- [가입·권한·편집](docs/web-detail.md) · [프로젝트와 채널](docs/project-chat.md)
- [화면과 접근성](docs/ui-design.md) · [PostgreSQL 설계](docs/database-design.md) · [Rust 기술 선택](docs/rust-stack.md)

워크스페이스는 각 사용자의 서버 분류함입니다. 회원·역할·소유권·용량은 서버 단위로 관리합니다. 설치형 앱과 외부 에이전트 연동은 웹 시범 버전 이후에 다룹니다.
