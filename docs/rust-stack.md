---
title: SynaLogue Rust 적용 범위와 기술 스택 결정서
date: 2026-12-20
tags: [public-note, 설계, rust]
---
# SynaLogue Rust 적용 범위와 기술 스택 결정서

**상태:** 설계 기준선. 실제 성능·기기 호환성은 검증 전이다. [전체 설계](architecture.md)와 [기능표](features.md)의 기술 선택을 구체화한다.

## 1. 핵심 결정

Rust는 서버의 권한·실시간 전달·작업 실행과 설치형 앱의 로컬 저장·동기화를 맡는다. 웹과 설치형 앱은 TypeScript 편집기와 화면을 공유한다. 첫 웹 배포 단위는 Rust 서버 한 개, 정적 웹 자산, **PostgreSQL**, 비공개 첨부 디렉터리다. [PostgreSQL 상세 설계](database-design.md)를 따른다.

```mermaid
flowchart LR
  Web[웹 React와 CM6] --> API
  PC[설치형 공통 화면] --> Local[기기 Rust 문서 엔진]
  Local --> Device[(기기 DB와 로컬 첨부)]
  Local <-->|선택 동기화| API
  PC -->|온라인 협업| API
  Plugin[격리된 원본 플러그인] -->|제한 IPC| PC
  Mobile[후속 iOS] --> API
  subgraph Rust[Rust 서버]
    API[Axum REST와 WebSocket] --> Policy[세션과 권한]
    Policy --> Doc[문서와 가상 Vault]
    Policy --> Chat[프로젝트와 채널]
    Policy --> Job[작업과 변경안]
    Worker[이벤트 처리와 색인] -->|검증된 변경 ID| API
  end
  Doc --> PG[(서버 PostgreSQL)]
  Chat --> PG
  Job --> PG
  PG --> Worker
  Doc --> Blob[비공개 첨부]
  External[후속 · 외부 에이전트 또는 연결기] <-.채널 참여와 인계 REST·WS.-> API
```

## 2. 영역별 선택과 대가

| 영역·연결 기능 | 선택 | 이점 | 비용과 통제 |
|---|---|---|---|
| 서버 공통 P01~13 | Rust stable, Edition 2024, Axum·Tokio·Tower·Serde | 하나의 권한 경로로 HTTP·실시간·작업 처리. 타입으로 상태를 구분하고 비동기 I/O 공유 | 컴파일·학습 비용. 오래 걸리는 파싱·압축은 동시 실행 수를 제한한 별도 작업으로 처리 |
| 저장 D01~10 | 서버 PostgreSQL + SQLx 우선, 설치형 기기 SQLite | 개인 문서의 오프라인 저장과 팀 동시 쓰기를 각각 최적화 | 서버 DB는 확정. 엔진별 SQL을 분리하고 로컬 저장 설계와 DB 시험으로 검증 |
| 편집 D03~09 | TypeScript strict, React, Vite, CodeMirror 6 | Rust 전용 웹 UI보다 기존 편집기·DOM 확장 활용이 쉽다. 웹과 PC 화면 재사용 | React가 레이아웃·블록 핸들·표를 담당하고 CM6가 텍스트·선택·실행 취소를 소유한다. 두 곳에 원문을 중복 저장하지 않는다 |
| 원문 해석 D04~08 | 서버 `pulldown-cmark` 기본 구문과 별도 위키 링크·속성 해석, 웹 CM6 Markdown 구문 트리 | 서버에서 신뢰할 수 있는 링크·검색 색인을 생성하고 웹에서는 즉시 편집 가능 | 두 파서 차이는 공통 입력·기대값으로 검증. 서버 파싱 결과로 전체 원문을 다시 출력하지 않는다. YAML 구현체는 유지보수·자원 제한 확인 후 선정 |
| 문서·채널 API C01~13 | REST JSON, `utoipa` → OpenAPI → `openapi-typescript`; WebSocket은 `schemars` → JSON Schema → TS 타입 생성 | 플랫폼과 언어에 독립적인 계약. 생성 결과로 변경점 검토 가능 | 코드 생성만으로 런타임 입력은 검증되지 않는다. 서버 역직렬화·제한 검사, 실제 송수신 표본과 스키마 대조 필수 |
| 실시간·작업 A01~11 | DB outbox, 작업 테이블, Tokio 작업자 | 초기 브로커 없이 재시작 후 누락 복구 | 지연·재시도·중복 제거를 운영해야 한다. 외부 모델과 임의 프로그램을 서버 프로세스에 직접 적재하지 않는다 |
| 검색 K01~07 | PostgreSQL 권한 필터와 한글 부분 검색, 필요 시 `pg_trgm` | 검색 결과와 접근 범위 일치, 별도 색인 서비스 운영비 절감 | 짧은 검색어·형태소·관련도 한계. 한글 1~2글자와 긴 본문 성능을 분리 측정 |
| 첨부 K03~07 | 비공개 로컬 저장소와 불변 첨부 ID, 향후 S3 호환 | 본문 수정 없이 저장 위치 이전 가능 | 서버·프로젝트 용량을 트랜잭션에서 예약. 원문에는 이식 가능한 상대 링크, DB에는 ID와 저장 키를 둔다. 서버가 조회 권한·크기·실제 형식을 확인하고 HTML·SVG는 직접 실행하지 않는다 |
| 인증·관측 | 이메일·비밀번호, Google, GitHub, 서버 세션, `tracing`과 요청 ID | 계정 제공자 교체와 장애 추적에 유리 | 검증 이메일 조건부 연결과 마지막 로그인 수단 해제 금지. 세션·토큰·문서 본문·프롬프트를 로그에 남기지 않는다 |
| 설치형 X01~05 | Electron 우선 실증, Tauri 비교 후보 | 동일 Chromium 환경에서 편집기·플러그인 DOM 동작 비교 용이 | Electron은 런타임 용량·메모리·보안 업데이트 비용이 있다. 실제 번들·자원 측정 전 최종 채택 보류 |
| 모바일 X06 | 공통 API·반응형 웹 우선, iOS 셸은 후속 결정 | 데스크톱 런타임 의존을 차단한다 | iOS 파일 접근·푸시·서명·배포 정책 별도 시험. 데스크톱 플러그인 지원을 자동 승계하지 않는다 |

이 문서의 PostgreSQL 쿼리·알림·검색은 서버 구현 설계다. 설치형 단계에서 Rust에 SQLite 로컬 저장·검색·변경 큐를 추가한다. 웹과 설치형은 같은 화면과 문서 동작 계약을 사용하되 개인 문서를 열 때 서버 API를 호출하지 않는다.

## 3. Rust 코드 경계

초기 Cargo 패키지 하나(`src/main.rs`, `src/routes.rs`, `src/platform/`, `src/modules/`)에 얇은 플랫폼 계층과 8개 도메인 모듈을 둔다. 별도 마이크로서비스나 전 기능 공통 저장소 프레임워크는 도입하지 않는다.

| 모듈 | 소유 데이터·책임 | 경계 |
|---|---|---|
| `platform` (`app`, `auth`, `db`, `error`, `http`) | `App`, `Tx`, `Error`, 세션 인증·요청 GUC, 쓰기 방어, 쿠키·보안 헤더 | 도메인 정책·SQL 금지. `modules`에 역의존하지 않는다 |
| `modules/identity` | 계정(`accounts`), 세션(`session`), 운영자 접근·2단계 인증(`access`, `stepup`), 계정 삭제(`account_delete`), OAuth(`oauth/*`) | `accounts`와 `stepup` 순환을 `access::operator`로 끊고, 웹의 버튼 숨김은 보안 판정에 쓰지 않는다 |
| `modules/documents` | 노트 CRUD·버전·휴지통(`notes`), 편집 임대(`leases`), 공유(`shares`), 변경안·승인(`proposals`), 임시저장(`drafts`), 카탈로그(`catalog/*`), 개인 첨부(`attachments`) | ETag·임대·멱등성·개인 첨부 용량과 `X-SynaLogue` 검사를 인증된 RLS 트랜잭션 안에서 유지한다 |
| `modules/team` | 서버·멤버십(`servers`), 프로젝트(`projects`), 채널(`channels`), 메시지(`messages`), 팀 업무(`tasks`), 스레드·반응·고정·주제(`threads/*`), 팀 파일(`files/*`) | 멤버십·보관 검사와 순번 할당을 커밋한 뒤에만 `App.updates`로 브로드캐스트한다 |
| `modules/social` | 사용자 검색·친구·요청(`friends`), 차단(`blocks`), 1:1·그룹 대화(`conversations`), 메시지(`messages`) | 계정에 귀속. `audience_version`·참여 순번·차단·중복 방지를 매 요청 RLS 트랜잭션에서 검사한다 |
| `modules/workspace` | 개인 서버 분류 폴더(`folders`), 개인 할 일(`tasks`) | 워크스페이스는 개인 분류 뷰일 뿐 서버·채널 권한 판정에 쓰지 않는다 |
| `modules/delivery` | WebSocket `/events`(`events`), 통합 알림·음소거(`notifications`, `read_model`) | `/events`는 정확한 Origin·세션과 채널 가시성을 재검사한다. 실패한 쓰기를 이벤트로 전송하지 않는다 |
| `modules/search` | 통합 검색(`query`), 개인 북마크(`bookmarks`) | 교차 도메인 읽기 전용 모델. 현재 RLS 권한과 일치하는 항목만 반환한다 |
| `modules/support` | 운영자 지원 열람 권한(`grants`), 승인된 노트 읽기(`read`) | `SET LOCAL app.support_target`을 요청 트랜잭션 범위로 한정하고 만료·회수를 검증한다 |

- 후속 확장: 공통 업무 추상화(`work`)나 외부 장비·에이전트 연동은 실제 공유 규칙이 확정될 때 별도 모듈로 승격한다.
- 모듈 내부 SQL을 타 도메인에 노출하지 않는다. 교차 변경은 명시적 `pub(crate)` 유스케이스에서 같은 트랜잭션을 공유하며 동기 순환 호출을 금지한다. 두 번째 실제 소비자, 독립 배포 필요, 장애 격리 또는 계측된 빌드 병목이 생길 때 크레이트 분리를 검토한다.

## 4. 호환성 규칙

실시간·증분 전송은 JSON을 유지한다. 분석용 대량 반출은 선택형 Parquet 후보로 분리하고, 초기 다운로드는 압축 NDJSON과 기기 적재 비용까지 비교 후 결정한다.

1. **문서**: 불변 문서 ID, 가상 경로, 기준 버전, 원문 SHA-256을 구분한다. 이동과 복원도 새 버전이다. 한글 조합, 이모지, CRLF, YAML 주석, 코드 펜스, 위키 링크, 컬럼 표식, 미지원 구문을 공통 시험 자료로 둔다. Rust 바이트와 JS UTF-16 범위는 명시적으로 변환한다.
2. **HTTP**: `/api/v1`에서 선택 필드 추가를 우선한다. 기존 필드 제거·필수화·의미 변경은 새 버전으로 낸다. 생성된 명세의 차이와 이전 클라이언트 시험을 CI에서 검사한다. 중복 방지 키를 재사용하면 동일 입력에만 기존 결과를 반환한다.
3. **이벤트**: `event_id, server_id?, aggregate_type, aggregate_id, seq, schema_version, kind, occurred_at`을 공통 필드로 둔다. 계정 단위 이벤트는 `server_id`를 비우고 개인 워크스페이스 ID는 권한·라우팅에 쓰지 않는다. 각 문서·채널 행을 잠그고 순번을 증가시킨다. 서로 다른 채널 간 전역 순서는 보장하지 않는다. 누락은 해당 범위에서 다시 조회하며 알 수 없는 필수 이벤트는 스냅샷으로 복구한다.
4. **DB**: 컬럼 추가 → 구·신버전 호환 읽기/쓰기 → 데이터 이행과 대조 → 이전 버전 지원 종료 후 제거 순서다. 코드 롤백 시 기존 자료가 읽혀야 한다. 파괴적 변경과 코드 배포를 한 번에 하지 않는다.
5. **플러그인**: 호환 계약의 직접 실행이 필수다. `Vault`, `MetadataCache`, `Workspace`, `Editor`를 공통 호환 모듈로 제공한다. 권한 허용 범위의 로컬 캐시만 동기 읽기를 지원한다. 동기 API 때문에 메인 UI에서 DB나 IPC 완료를 기다리지 않는다. 캐시가 준비되지 않으면 명시적으로 실패한다.
6. **실행 제한**: 비격리 모드를 제공하지 않는다. 임의 셸·네이티브 모듈·보관함 밖 `fs` 접근은 지원하지 않는다. 실제 앱 동기화와 원본 번들 직접 실행의 결과를 구분한다. macOS·Windows 각각에서 공식 샘플과 실제 커뮤니티 플러그인 한 개 이상이 설치·실행·저장·재시작·비활성화 시험을 통과해야 한다.

## 5. 실시간 전송과 장애 복구

다음 SQL은 서버 PostgreSQL의 구현 예다. 후속 설치형 SQLite에서는 짧은 쓰기 트랜잭션과 단일 선점 작업자·주기 조회로 대체한다. 원본 변경과 전달 기록의 원자성, 재처리 안전성은 두 저장소 모두 검증해야 한다.

문서·메시지 쓰기와 outbox 행을 함께 커밋한다. `LISTEN/NOTIFY`는 작업자를 깨우는 신호이며 주기적인 미처리 행 조회를 병행한다. `SKIP LOCKED`만으로 순서가 보장되지는 않는다. 순서가 필요한 소비자는 같은 대상의 선행 미완료 이벤트가 있으면 다음 이벤트를 선점하지 않는다. 처리 기한이 지난 임대는 재회수한다.

전달은 중복될 수 있다. 소비자와 `event_id` 조합을 고유하게 하고 DB 부수 효과와 처리 기록을 함께 커밋한다. 재시도는 간격을 늘리고 한도 초과 시 격리한다. 순서 의존 대상은 격리 건을 복구하거나 기준 상태를 다시 만들 때까지 후속 처리를 보류한다. 다른 대상은 계속 처리한다. 외부 호출은 제공자의 중복 방지 키를 쓰고, 결과를 모르는 비가역 호출은 자동 재실행하지 않는다.

## 6. 확장 조건과 검증 계획

아래 수치는 **초기 시험 목표**이며 측정 결과나 수용 인원 보증이 아니다. 개발 환경의 격리 DB에서 가상 노트 1만 건·메시지 10만 건·동시 접속 100개를 시작점으로 읽기·쓰기·검색·재접속을 섞어 15분씩 3회 측정한다. 장비와 본문 크기, 요청률, 캐시 상태를 기록한다. 외부 모델 응답 시간은 분리한다.

| 지표·증상 | 우선 조치 | 다음 선택 |
|---|---|---|
| 저장 API p95 300ms, 채팅 커밋→수신 p95 500ms 목표 초과 | DB 잠금·쿼리·연결 풀·느린 구독자 확인 | 여러 노드 간 전달이 병목이면 Redis Streams 또는 NATS JetStream 중 하나 비교 |
| 검색 p95 500ms 초과 또는 한글 검색 누락 | 실행 계획·인덱스·정규화와 권한 필터 검증 | 별도 검색 서비스 비교. 원본 권한 재검사 필수 |
| 작업 대기 때문에 채팅 지연·메모리 압박 지속 | 실행 동시성·자원 예산 제한 | 동일 코드에서 작업자 프로세스 먼저 분리 |
| 같은 문서의 동시 편집으로 수동 병합 반복 | 충돌 빈도와 손실·병합 시간을 측정 | 동시 타이핑이 필요할 때 Yjs·Loro 비교. DB 버전과 승인 경계 유지 |
| 양쪽 파서의 동일 오류 반복 | 공통 원문 시험 강화 | 순수 파싱 부분만 Rust/WASM 공유 검토 |
| 첨부 용량·복구 시간·다중 호스트 요구 증가 | 크기·무결성·복원 시간 계측 | S3 호환 저장소로 복사·대조 후 참조 교체, 원본은 검증 전 유지 |

성능과 별도로 권한 밖 자료 노출·저장 손실·중복 승인 적용은 한 건이라도 발생하면 출시를 중단한다.

## 7. 의존성·배포 정책

SQLx 채택 시 서버와 기기 저장 모듈을 별도 빌드 대상으로 분리한다. DB별 feature와 검증용 DB·마이그레이션·오프라인 메타데이터를 분리해 CI에서 각각 검사한다. 아래 SQLx 명령은 해당 후보에만 적용한다.

- 구현 시작 시 지원 중인 stable Rust 정확한 버전을 `rust-toolchain.toml`에 고정하고 `Cargo.lock`을 보관한다. Node LTS·pnpm 버전과 `pnpm-lock.yaml`도 고정한다. 후보 버전을 실제 환경에서 검증하기 전에 임의의 최신 버전을 확정하지 않는다.
- CI는 잠금 파일 고정 설치, `cargo fmt --check`, Clippy, Rust 테스트, SQLx `.sqlx` 오프라인 메타데이터와 `cargo sqlx prepare --check`, TS 타입 검사, 계약 차이·회귀 시험을 수행한다. 신규 의존성의 유지 상태·라이선스·보안 공지·전이 의존성을 `cargo-deny`와 패키지 감사로 확인한다.
- 모델 SDK·키·도구 실행은 외부 프로그램이 관리한다. SynaLogue는 후속 에이전트 참여 계약으로 대화와 인계를 지원한다. 스토리지·인증 제공자를 바꿔도 문서 ID, 원문, 첨부 링크 및 작업 이력은 유지한다. `BlobStore`는 저장·조회·무결성 확인에 필요한 작은 인터페이스로 제한한다.
- 개발 환경에서 동일 커밋을 검증·패키징하고 운영 환경에서는 출처·해시 검증을 통과한 배포본만 사용한다. DB와 첨부의 같은 복구 시점을 확인하고 코드 롤백을 시험한다. macOS·Windows 검증은 해당 OS의 별도 빌드·시험 환경이 필요하다.

**참고한 공식 자료:** [Electron 샌드박스](https://www.electronjs.org/docs/latest/tutorial/sandbox) · [Tauri 플랫폼별 WebView](https://v2.tauri.app/reference/webview-versions/) · [PostgreSQL 잠금](https://www.postgresql.org/docs/current/sql-select.html) · [NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html) · [SQLx 오프라인 검사](https://docs.rs/sqlx/latest/sqlx/macro.query.html) · [utoipa](https://docs.rs/utoipa/latest/utoipa/) · [Obsidian 공개 API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
