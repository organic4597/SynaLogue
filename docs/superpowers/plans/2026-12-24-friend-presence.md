# 친구 접속 상태 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 친구 목록에 Discord식 접속 상태 점과 텍스트를 표시하고 내 상태를 선택할 수 있게 한다.

**Architecture:** `user_presence` 테이블과 RLS, 30초 하트비트, 90초 TTL, `GET/PATCH /social/presence`, `POST /social/presence/heartbeat`, 친구 목록 `presence` 필드로 구성한다.

**Tech Stack:** Rust/Axum, PostgreSQL RLS, React/TypeScript, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-24-friend-presence-design.md`

## Global Constraints

- 상태 값은 `online|offline|away|dnd`만 친구에게 노출한다.
- 모드 값은 `auto|online|away|dnd|invisible`이며 잘못된 모드는 400이다.
- TTL은 90초, 하트비트 주기는 30초, 숨김 탭/오프라인에서는 보내지 않는다.
- 상태는 색상 점과 한글 텍스트를 함께 제공한다.
- 정확한 마지막 접속 시각은 API에 노출하지 않는다.

## Review Focus

- 친구 관계가 끊기면 즉시 상태 조회가 막혀야 한다.
- 차단 관계에서는 친구 정책보다 차단 조건이 우선한다.
- `invisible`과 TTL 만료는 친구에게 오프라인으로만 보인다.
- 하트비트가 자기 모드를 덮어쓰지 않아야 한다.
- 계정 tombstone 삭제 시 `user_presence`가 함께 삭제되어야 한다.

---

### Task 1: DB/RLS와 상태 계산

**Files:**
- Create: `migrations/0032_social_presence.sql`
- Test: `tests/hardening.sh`

- [ ] **Step 1: RLS·seed·공격 케이스를 추가하고 실패 확인** — 친구 읽기, 비친구 차단, TTL 계산, 자기 쓰기, 직접 INSERT/UPDATE/DELETE 방어를 검증한다.
- [ ] **Step 2: 마이그레이션 구현** — `app.user_presence`, `app.presence_status`, self/friend 정책, `synalogue_app` grant, 계정 삭제 트리거를 추가한다.
- [ ] **Step 3: `bash tests/hardening.sh` 통과 확인**

### Task 2: Presence API와 친구 목록 필드

**Files:**
- Create: `src/modules/social/presence.rs`
- Modify: `src/modules/social/mod.rs`
- Modify: `src/modules/social/friends.rs`
- Test: `web/tests/presence.spec.ts`

- [ ] **Step 1: API 테스트를 먼저 추가하고 실패 확인** — 기본 `auto/offline`, 하트비트 후 `online`, 수동 `away`, `invisible` 시 친구에게 `offline`, 잘못된 모드 400, 검색 응답에 `presence` 없음.
- [ ] **Step 2: 최소 구현** — `GET/PATCH /social/presence`, `POST /social/presence/heartbeat`, 친구 목록 `presence` 필드.
- [ ] **Step 3: `web/tests/presence.spec.ts --grep API` 통과 확인**

### Task 3: Discord식 친구 목록 UI와 하트비트

**Files:**
- Modify: `web/src/features/social/Social.tsx`
- Modify: `web/src/main.tsx`
- Modify: `web/src/styles/app.css`
- Test: `web/tests/presence.spec.ts`

- [ ] **Step 1: UI 테스트를 먼저 추가하고 실패 확인** — 친구 탭 `내 접속 상태` 셀렉트, 친구 카드 상태 점/텍스트, `자리비움` 변경 시 상대 목록 반영, `오프라인으로 표시` 시 오프라인 표시.
- [ ] **Step 2: 최소 구현** — 상태 선택 패널, `PresenceBadge`, 친구 카드 `data-user-id`, 전역 30초 하트비트, 색상/모양 CSS.
- [ ] **Step 3: `web/tests/presence.spec.ts` 전체 통과 확인**

### Task 4: 회귀 검증과 PR

- [ ] `cargo fmt --all --check`
- [ ] `cargo clippy --workspace --locked`
- [ ] `cargo test --workspace --locked`
- [ ] `bash tests/web.sh` 전체
- [ ] `bash tests/hardening.sh`
- [ ] 커밋, PR 생성, CI `test` 통과 후 `develop` 병합
