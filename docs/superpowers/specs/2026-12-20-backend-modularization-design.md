# SynaLogue 백엔드 구조 재구성 공동 설계안

- 상태: **공동 검토 v0.2 — Gemini 1차 수정안 반영, 최종 확인 대기**
- 기준 커밋: `6690cbcf2dbf89eda4d7486b49e0ebd8289414c597ce88053a9e888a1d947cc5`
- 대상: `192.168.1.168:/home1/SynaLogue`의 Rust 백엔드
- 원칙: 공동안 확정과 사용자 최종 승인 전까지 구현·운영 배포를 하지 않는다.

## 1. 목표

운영 중인 기능을 바꾸지 않으면서, 이후 기능 추가와 장애 대응이 특정 도메인 안에 머무르도록 만든다.

1. 파일 위치만 보고 책임과 의존성을 파악할 수 있어야 한다.
2. 각 도메인은 작은 공개 인터페이스 뒤에 라우트·유스케이스·SQL·응답 조립을 숨긴다.
3. 공통 인프라는 얇게 유지하고, 임의의 `common`·`utils`·서비스 로케이터로 키우지 않는다.
4. 한 번에 재작성하지 않고, 각 단계가 컴파일·테스트·배포 가능한 작은 커밋이 되게 한다.
5. 현재의 단일 서버 운영 단순성을 유지하고, 실제 병목이 측정되기 전에는 분산 구성 요소를 추가하지 않는다.

## 2. 현재 상태와 문제

- 단일 바이너리 크레이트이며 `src/` 바로 아래 16개 파일, 총 11,332줄이다.
- 모든 기능 모듈이 라우터, 핸들러, 요청 DTO, 인라인 SQL, 트랜잭션, JSON 응답 조립을 함께 가진다.
- `use super::*`가 루트의 `App`·`Error`·`Tx`·인증·쿠키·오류 생성기를 암묵적으로 주입한다. 파일만 보고 실제 의존성을 알기 어렵다.
- `accounts ↔ stepup` 순환 호출이 있다. OAuth도 계정·세션 구현에 직접 의존한다.
- `oauth.rs` 1,663줄, `social.rs` 1,638줄, `notes.rs` 1,483줄, `team.rs` 1,081줄 등 절차와 SQL이 큰 파일에 집중돼 있다.
- Rust 단위 시험은 14개뿐이며, 대부분의 동작 보장은 PostgreSQL·셸·Playwright 통합 시험에 있다.
- `cargo test --locked`는 통과하지만 `cargo fmt --check`는 기존 코드 전체에서 실패한다. 현재 CI는 포맷을 강제하지 않는다.
- 실시간 알림은 용량 64의 프로세스 내부 `broadcast::channel`에 의존한다. 현재 단일 인스턴스에는 적합하지만, 버퍼 초과 시 `Lagged` 재동기화 정책과 다중 인스턴스 전달은 별도로 해결해야 한다.

## 3. 바꾸지 않을 계약

구조 재구성과 동작 변경을 같은 커밋에 섞지 않는다.

- `/api/v1/*` 경로·HTTP 메서드·상태 코드·JSON 키와 값 형태·오류 문구를 유지한다.
- `/api/v1/events` WebSocket, Origin 검사, 인증 쿠키, 보안 헤더, 정적 파일 fallback을 유지한다.
- 요청 본문 제한, 전역 쓰기 방어와 개인 첨부의 추가 헤더 검사처럼 서로 다른 기존 동작도 유지한다.
- 트랜잭션 범위, commit/rollback 지점, `SET LOCAL app.user_id`·`app.session_id`·`app.support_target`, RLS 판정을 유지한다.
- SQL 마이그레이션·DB 함수·트리거·역할·권한은 변경하지 않는다.
- SQL이 만드는 JSON projection을 구조 재구성과 동시에 typed model로 바꾸지 않는다. 응답 직렬화 변경은 별도 과제다.
- 메시지 저장 후 broadcast, 멱등성 기록, 편집 임대, OAuth state/PKCE, TOTP replay 방지의 순서를 유지한다.
- `web/**`, `migrations/**`, `deploy/**`는 이번 백엔드 구조 작업에서 수정하지 않는다.
- OAuth 운영 자격 설정, 외부 에이전트, 설치형 앱, 클라우드 실행은 범위 밖이다.

## 4. 합의한 1차 목표 구조

단일 Cargo 패키지와 단일 실행 파일을 유지한다. crates/workspace 분리나 마이크로서비스는 도입하지 않는다.

```text
src/
  main.rs                    # 설정 로드, 의존성 조립, 서버 시작
  routes.rs                  # 최상위 라우터와 미들웨어 순서
  platform/
    mod.rs                   # 작고 명시적인 공통 인터페이스
    app.rs                   # App, 설정, PgPool, broadcast sender
    error.rs                 # Error와 오류 응답 매핑
    db.rs                    # Tx 및 트랜잭션 보조 함수
    auth.rs                  # 세션 인증, 요청 GUC, 쓰기 방어
    http.rs                  # 쿠키·다이제스트·보안 헤더·HTTP 보조
  modules/
    identity/                # 계정, 세션, step-up, 계정 삭제, OAuth
    documents/               # 노트, 버전, 임대, 공유, 변경안, 카탈로그, 개인 첨부
    team/                    # 서버, 멤버십, 프로젝트, 채널, 스레드, 팀 업무·파일
    social/                  # 친구, 차단, 개인·그룹 대화
    workspace/               # 개인 워크스페이스 분류와 개인 할 일
    delivery/                # 이벤트, 알림, 읽음 상태
    search/                  # 통합 검색, 북마크
    support/                 # 운영자 지원 열람
```

이 트리는 **목표 책임 지도**이지 한 번에 만들 폴더 목록이 아니다. 실제 이동은 작은 커밋으로 나누며, 경계가 코드와 맞지 않으면 구현 전에 설계를 수정한다.

### 4.1 1차 구조에서 제외한 것

- `modules/work/`는 만들지 않는다. 개인 할 일·팀 업무·노트 변경안은 테이블과 RLS가 다르므로, 선행 통합 근거가 없다. 각 소유 모듈에 유지하고 실제 공통 도메인 규칙이 확인될 때 승격한다.
- `social`을 `team`이나 `collaboration`에 합치지 않는다. 서버·프로젝트 ACL과 친구·차단·`audience_version` 권한 모델이 다르고, 합치면 4,000줄이 넘는 비대 모듈이 된다.
- `operations/support` 같은 불필요한 2단 중첩을 만들지 않고 `modules/support/`로 둔다.
- `platform/middleware.rs`를 별도로 만들지 않는다. 보안 헤더와 guard는 각각 `http.rs`·`auth.rs`에 둔다.

### 4.2 platform은 작게 유지한다

platform에 둘 수 있는 것은 여러 도메인이 실제로 공유하고 도메인 정책이 없는 것뿐이다.

- `App`, `Error`, `Tx`, 세션 인증과 요청 GUC 설정
- 공통 미들웨어, 쿠키·다이제스트·HTTP 오류 변환
- 라우터 조립과 서버 시작

다음은 platform으로 올리지 않는다.

- 특정 도메인의 권한 판정, SQL, 응답 projection
- 한 곳에서만 쓰는 날짜·UUID·파일명 검증
- 모든 함수를 담는 `utils.rs`, 범용 repository, 서비스 로케이터

### 4.3 도메인 내부는 가로 계층이 아니라 세로 기능으로 나눈다

모든 모듈에 `routes/handlers/queries/types`를 기계적으로 만들지 않는다. 한 기능을 수정할 때 여러 가로 파일을 오가지 않도록, 각 세로 파일이 자신의 handler·SQL·DTO를 함께 소유한다.

```text
modules/documents/
  mod.rs          # 공개 인터페이스: routes()와 소수의 명시적 함수
  notes.rs        # 노트 CRUD·버전·핵심 projection
  leases.rs       # 편집 임대
  shares.rs       # 공유
  proposals.rs    # 변경안·검토·승인
  catalog.rs      # 카탈로그·저장 보기
  attachments.rs  # 개인 첨부
```

- `mod.rs` 밖으로 공개할 항목은 `pub(crate)`로 제한하고 명시적으로 나열한다.
- 두 곳 이상에서 실제로 공유되는 핵심 helper만 모듈 내부 private 항목으로 둔다.
- 다른 모듈은 상대방의 handler나 SQL을 호출하지 않고, 필요한 유스케이스 함수만 호출한다.
- 구현체가 하나뿐인 repository trait, 불필요한 adapter, 범용 CRUD 계층은 만들지 않는다.
- `notifications`·`search`처럼 여러 도메인을 읽는 모듈은 읽기 모델임을 명시하고, 자신의 질의 파일에 교차 조회를 격리한다. 다른 도메인의 쓰기 함수를 우회 호출하지 않는다.
- `identity/oauth/`처럼 한 파일이 1,600줄을 넘는 경우에만 하위 폴더를 두고 config·flow·provider·account 연결로 나눈다.

## 5. 의존성과 트랜잭션 규칙

### 5.1 의존 방향

```text
main/routes → platform + modules::routes()
modules     → platform
module A    → module B의 명시적 pub(crate) 유스케이스만 허용
platform    → modules 의존 금지
```

- 동기 순환 호출을 금지한다. 우선 `accounts ↔ stepup`을 끊는다.
- 운영자 확인은 `identity`의 명시적 인터페이스(운영자 권한 + step-up 요구)로 제공한다.
- OAuth는 세션 생성의 구체적인 내부 구현 대신 안정된 세션 발급 인터페이스를 사용한다. OAuth 고유의 state·PKCE·GUC 흐름은 유지한다.
- 교차 도메인 쓰기가 필요하면 handler끼리 호출하지 말고 하나의 응용 유스케이스에서 같은 트랜잭션을 전달한다.

### 5.2 DB·RLS가 실질적인 통합 계층이다

- 각 쿼리는 기존과 같은 트랜잭션과 연결에서 실행한다.
- 트랜잭션을 handler에서 임의로 여러 개로 나누거나, 권한 확인만 application 코드로 옮기지 않는다.
- 지원 열람의 `SET LOCAL app.support_target` 범위를 유지한다.
- DB 함수·트리거·RLS를 Rust 코드로 재구현하지 않는다.
- SQL 문자열을 이동할 때는 projection·정렬·잠금·중복 방지 조건을 함께 옮기고, 별도 개선은 후속 변경으로 분리한다.

## 6. 현재 파일의 목표 배치

| 현재 파일 | 1차 목표 | 주의점 |
|---|---|---|
| `main.rs` | `main.rs`, `routes.rs`, `platform/*` | 미들웨어·fallback·`/api/v1` 중첩 순서 유지 |
| `accounts.rs`, `account_delete.rs`, `stepup.rs`, `oauth.rs` | `identity/*` | 순환 제거, OAuth 내부를 세로 기능으로 분리 |
| `notes.rs`, `catalog.rs`, `extras.rs` | `documents/*` | 임대·공유·변경안·카탈로그 projection과 개인 첨부 정책 유지 |
| `team.rs`, `threads.rs`, `teamfiles.rs` | `team/*` | 채널 권한·보관 상태·메시지 순번·업무·업로드 제한 유지 |
| `social.rs` | `social/*` | 친구·차단·대화 membership과 `audience_version` 유지 |
| `workspace.rs` | `workspace/*` | 개인 분류와 권한을 혼동하지 않음 |
| `notifications.rs`, WebSocket 이벤트 | `delivery/*` | 교차 도메인 읽기 모델과 프로세스 내 broadcast 유지 |
| `search.rs` | `search/*` | 검색 SQL과 북마크를 분리하되 권한 필터 유지 |
| `support.rs` | `support/*` | 지원 열람 GUC와 시간 제한 유지 |

## 7. 점진적 전환 순서

각 단계는 독립 커밋이며, 이전 단계만으로도 빌드·시험·운영이 가능해야 한다.

### 0단계: 기준선 고정

- 현재 라우트·메서드·미들웨어·본문 제한 목록을 기록한다.
- `cargo test`, Clippy, PostgreSQL·배포·하드닝·보존·백업·성능·Playwright 43개 시험의 기준선을 남긴다.
- 대표 응답의 JSON 키와 오류 응답을 계약 표본으로 보존한다.

### 1단계: 포맷 전용 커밋

- 구조 이동 전에 `cargo fmt`만 적용한 단독 `style:` 커밋을 만든다.
- 해당 커밋을 `.git-blame-ignore-revs`에 등록한다.
- 이후 구조 이동 diff에서 rustfmt 잡음을 제거하고, `cargo fmt --check`를 바로 검증·CI 게이트로 사용한다.
- 포맷 커밋과 로직·파일 이동을 섞지 않는다.

### 2단계: platform 추출과 명시적 import

- `main.rs`에서 `App`·`Error`·`Tx`·인증·HTTP 공통 기능을 `platform`으로 이동한다.
- 최상위 라우터 조립은 `routes.rs`에 둔다.
- 기능 모듈의 `use super::*`를 명시적 import로 바꾼다.
- 직후 작은 커밋으로 `accounts ↔ stepup` 순환을 끊고, 함수 본문과 SQL은 가능한 한 그대로 둔다.

### 3단계: identity 경계 정리

- 세션 발급, 운영자·step-up 요구, 비밀번호 검증을 작은 인터페이스로 정리한다.
- OAuth를 설정·흐름·제공자 adapter·계정 연결로 나누되, 기존 OAuth 단위 시험을 먼저 유지·보강한다.

### 4단계: documents 세로 분리

- `notes`의 공통 잠금·projection·멱등성 helper를 모듈 내부 코어로 모은다.
- CRUD/버전, 임대, 공유, 변경안·검토, 카탈로그, 개인 첨부를 세로 파일로 나눈다.
- 응답 projection SQL은 그대로 재사용해 키·정렬·값 형태가 달라지지 않게 한다.

### 5단계: team 세로 분리

- 서버·멤버십, 프로젝트·채널, 메시지, 스레드·토픽, 팀 업무, 팀 파일로 나눈다.
- 채널 권한·보관 상태·메시지 순번·broadcast 순서를 유지한다.
- 팀 파일과 개인 첨부의 공통 primitive는 정책 차이를 고정한 뒤에만 추출한다. 업로드 파서·quota·MIME fallback을 성급히 통합하지 않는다.

### 6단계: social과 나머지 모듈

- `social`을 친구·차단, 대화 membership, 메시지로 나눈다.
- 대화 projection 중복은 **같은 SQL 의미를 유지한다는 시험을 먼저 추가한 뒤** 하나로 합친다.
- `delivery`는 알림 질의와 이벤트 전달을, `search`는 질의와 북마크를 분리한다.
- `workspace`·`support`는 응집된 상태를 유지하며 필요한 내부 helper만 정리한다.

### 7단계: 문서화·품질 게이트

- 각 모듈 `mod.rs`에 책임, 공개 인터페이스, 트랜잭션·권한 불변 조건을 짧게 기록한다.
- 죽은 코드와 불필요한 `pub`를 제거한다.
- 포맷·Clippy·전체 CI를 통과시키고 구조 문서를 현재 트리에 맞춘다.

## 8. 검증 전략

### 단계별 필수 검증

- `cargo fmt --check` — 포맷 기준선 커밋 이후
- `cargo clippy --locked`
- `cargo test --locked`
- 변경 도메인의 PostgreSQL·하드닝·웹 시험
- 라우트 목록과 대표 요청/응답 표본 비교

### 통합 검증

- `tests/postgres.sh`: RLS·DB 정책
- `tests/deploy.sh`: 역할·부트스트랩
- `tests/web.sh`: Playwright 43개, WebSocket, 보안 헤더, 복원
- `tests/hardening.sh`: 직접 SQL 위조 차단
- `tests/retention.sh`, `tests/backup.py`: 보존·백업
- `tests/perf.sh`: 질의 계획과 HTTP 지연 비교

### 추가할 계약 회귀 표본

Playwright 43개 외에 다음을 보강한다.

1. 전체 `/api/v1/*` 라우트·메서드·본문 제한·`{error: ...}` 오류 JSON 목록 비교
2. guard·보안 헤더·`ServeDir` fallback 순서가 정상 응답뿐 아니라 4xx/5xx와 정적 파일에서도 유지되는지 확인
3. `SET LOCAL`로 설정한 `support_target`·`invite_code_hash` 등이 풀 반환 후 다음 요청으로 누수되지 않는지 확인
4. `From<sqlx::Error>`의 unique/FK/check/RLS 위반 매핑에서 상태 코드와 한국어 메시지가 같은지 확인
5. 순환 제거 후 `/admin/*`·`/support/*`가 비운영자, step-up 미인증, 만료 상태를 계속 거부하는지 확인
6. 로그인·Secure 쿠키·TOTP·초대 가입·OAuth 비활성 상태
7. 노트 ETag·편집 임대·멱등 재시도·변경안 승인
8. 서버/채널 권한, 비공개 대화 참여 시점, 메시지 순번
9. 개인·팀 첨부 업로드/다운로드와 quota
10. WebSocket `101`, 알림·읽음 상태, 지원 열람의 만료·철회

성능은 같은 168 환경에서 변경 전후를 비교하고, 실행 계획이나 지연이 나빠지면 구조 이동과 별도로 원인을 조사한다.

## 9. 운영 구성 제안

### 9.1 현재 유지할 것

- Rust 단일 프로세스 + 정적 웹 자산 + PostgreSQL 18.7
- 앱 `127.0.0.1:39743`, DB `127.0.0.1:55432`, 기존 Cloudflare Tunnel
- `synalogue_owner` / `synalogue_app` / `synalogue_maintenance` 역할 분리와 RLS
- 168에서 검증·패키징·GitHub Release, 101에서 체크섬·출처를 확인한 산출물을 재빌드 없이 설치
- `releases/<version>` + `current` 심볼릭 링크, systemd, 코드 롤백 경로
- DB에 저장된 첨부를 포함하는 일관된 백업과 격리 복원 훈련
- 호스트 정책에 따른 WD NAS의 접근 제한 백업 폴더와 최신 검증 복구 세트 유지
- 보존·백업은 systemd timer로 실행하고 앱 프로세스에 예약 작업을 넣지 않음

### 9.2 지금 추가하지 않을 것

- Kubernetes, 마이크로서비스, Redis/NATS, 별도 검색 서버
- S3/파일시스템으로의 첨부 이전
- ORM 또는 SQLx compile-time 전환
- 다중 앱 인스턴스

이들은 구조 재구성의 전제 조건이 아니라, 측정된 요구가 생겼을 때 별도 설계할 선택지다.

### 9.3 관측성과 확장 관문

구조 재구성과 섞지 않는 별도 운영 backlog로 다음을 우선 검토한다.

1. **Health/Readiness:** `/healthz`는 프로세스 생존만, `/readyz`는 경량 `SELECT 1`로 DB 준비 상태만 확인한다. 내부 오류·설정·비밀을 응답에 노출하지 않으며 공개 범위도 함께 정한다.
2. **수평 확장:** 앱을 두 개 이상 띄우기 전에 프로세스 내 broadcast를 PostgreSQL `LISTEN/NOTIFY` 또는 검증된 broker 기반 전달로 바꾼다.
3. **이벤트 누락 재동기화:** 현재 `broadcast::channel(64)`의 `Lagged`를 조용히 건너뛰지 않는다. 클라이언트가 스냅샷을 다시 읽거나 재연결하도록 하고, 재연결 시 현재 권한을 다시 검사하는 정책을 문서·시험으로 고정한다.
4. **첨부 증가:** 첨부가 DB에 있으므로 백업 크기와 복원 시간이 함께 증가한다. 저장소 이전은 별도 마이그레이션으로 다루고, 이전 전까지 DB 일관 백업을 유지한다.
5. **운영 알림:** 오류율·지연·DB pool·디스크·백업 성공 알림을 최소 범위로 검토한다. 로그에 세션·토큰·문서 본문을 남기지 않는다.

## 10. 예상 위험과 대응

| 위험 | 대응 |
|---|---|
| `use super::*` 제거 중 누락·이름 충돌 | platform 추출 직후 명시적 import로 컴파일하고 작은 커밋 유지 |
| JSON 응답 키·정렬·숫자 형태 변경 | 기존 SQL projection을 그대로 이동하고 대표 응답 표본 비교 |
| RLS·GUC·트랜잭션 경계 변경 | 쿼리 이동과 권한 로직 변경을 분리하고 PostgreSQL·하드닝·GUC 누수 시험 필수화 |
| 순환 의존을 새 추상화로 숨김 | identity부터 명시적 인터페이스로 끊고 역방향 의존을 금지 |
| 가로 계층 분할로 한 기능 수정 시 여러 파일을 오감 | 세로 기능 파일이 handler·SQL·DTO를 함께 소유하고 공유 helper만 private으로 둠 |
| 대량 이동으로 리뷰·충돌·blame 어려움 | 포맷 전용 커밋과 이동 전용 커밋을 분리하고 한 번에 한 도메인만 변경 |
| 공통화로 정책 차이 소실 | 날짜·MIME·첨부·감사 helper는 의미가 같은지 확인 후에만 통합 |
| 웹 작업과 충돌 | `web/**` 미수정, API 계약 유지, 결합 후 전체 CI 재실행 |
| 구조 변경 중 성능 저하 | 각 단계에서 질의 계획·지연을 비교하고 SQL 재작성은 별도 과제로 분리 |

## 11. Gemini 1차 검토 반영 내역

| 검토 의견 | v0.2 반영 |
|---|---|
| `work` 선행 통합은 YAGNI | 1차 트리에서 제거하고 각 소유 모듈에 유지 |
| `social`은 권한 모델이 다르므로 독립 | `modules/social/`로 독립 |
| `operations/support` 2단 중첩 불필요 | `modules/support/`로 단순화 |
| platform 7개 파일은 과도 | `mod/app/error/db/auth/http` 6개로 축소 |
| 포맷 커밋을 구조 이동 전에 단독 실행 | 1단계에 배치하고 `.git-blame-ignore-revs` 추가 |
| 가로 계층보다 세로 기능 분할이 유지보수에 유리 | 모든 도메인의 기본 분할 원칙을 세로 기능으로 변경 |
| health/readiness와 `Lagged` 재동기화 필요 | 구조 작업과 분리된 운영 backlog 및 확장 관문에 추가 |
| 라우트·미들웨어·GUC·sqlx 오류·권한 회귀 표본 필요 | 8절의 계약 회귀 표본에 추가 |

## 12. 합의 후 산출물

- Gemini가 v0.2에 최종 동의하면 이 문서를 공동안으로 확정한다.
- 사용자에게 최종 설계 승인을 요청한다.
- 승인 후 `writing-plans` 절차로 파일별 작업, 검증 명령, 커밋 경계를 포함한 실행 계획을 만든다.
- 구현은 168에서만 수행하고, 각 단계마다 테스트를 통과시킨다.
- 전체 CI와 운영 관점 검토가 끝난 뒤에만 릴리스·101 배포를 별도 승인으로 진행한다.
