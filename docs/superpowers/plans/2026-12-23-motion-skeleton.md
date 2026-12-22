# Motion and Skeleton Loading Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 라우트·탭·패널 전환을 부드럽게 만들고, 느린 데이터 로딩에 공통 스켈레톤을 적용한다.

**Architecture:** 기존 CSS 토큰 위에 `motion.css`의 진입 클래스를 얹고, 해시 라우트 전환만 `useSoftEnter` WAAPI 훅으로 처리한다. 스켈레톤은 `Skeleton.tsx` 프리미티브와 `skeleton.css`로 공통화해 각 기능의 로딩 분기에 연결한다. 새 런타임 의존성은 추가하지 않는다.

**Tech Stack:** React 19, TypeScript, Vite, CSS layers, Web Animations API, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-23-motion-skeleton-design.md`

## Global Constraints

- 전환은 120~200ms, opacity/transform만 사용한다. layout 속성 애니메이션 금지.
- `prefers-reduced-motion: reduce`에서는 이동과 shimmer를 제거한다.
- 스켈레톤 모양은 `aria-hidden="true"`, 루트는 `role="status"`와 접근 가능한 이름을 가진다.
- 새 npm 의존성을 추가하지 않는다.
- 모바일 390px에서 가로 overflow를 만들지 않는다.
- 기존 `navigation`, `ui-ux-craft`, `cursor-position` 테스트를 깨지 않는다.

## Review Focus

- 빠른 연속 탭 전환에서 WAAPI 애니메이션이 겹치거나 이전 화면이 남지 않아야 한다.
- lazy 라우트 로딩 중 스켈레톤이 레이아웃을 유지하고, 로드 후 같은 위치에 실제 콘텐츠가 나타나야 한다.
- reduced motion에서 스켈레톤이 정지하고 콘텐츠 접근에 영향이 없어야 한다.
- 스크린리더가 스켈레톤 조각을 읽지 않고 로딩 상태 이름만 들어야 한다.
- 로딩 전후 행 높이·간격 차이로 스크롤 위치가 튀지 않아야 한다.

---

### Task 1: 모션 토큰·공통 CSS·라우트 전환 훅

**Files:**
- Modify: `web/src/styles/tokens.css`
- Create: `web/src/styles/motion.css`
- Create: `web/src/app/useSoftEnter.ts`
- Modify: `web/src/main.tsx`
- Modify: `web/src/app/AppShellFrame.tsx`
- Test: `web/tests/motion-skeleton.spec.ts`

**Interfaces:**
- Produces: `useSoftEnter<T extends HTMLElement>(key: unknown): RefObject<T | null>`
- Produces: CSS classes `syna-enter`, `syna-enter-fade`, `syna-dialog-enter`, `syna-toast-enter`
- Consumes: `AppShellFrame`의 `.canvas` 요소와 `page`/`routeKey` 값

- [ ] **Step 1: 실패하는 라우트 모션 테스트 작성**

`web/tests/motion-skeleton.spec.ts`에 테스트를 추가한다. 가입/로그인 후 `#문서`로 이동하고, `.canvas`의 `getAnimations()`가 1개 이상인지 확인한다. reduced motion 컨텍스트에서는 0개인지 확인한다.

- [ ] **Step 2: 테스트 실패 확인**

Run: `cd /home1/SynaLogue-motion/web && npx playwright test tests/motion-skeleton.spec.ts --grep "라우트"`
Expected: FAIL, `.canvas`에 모션이 없음.

- [ ] **Step 3: 토큰·CSS·훅 구현**

`tokens.css`에 `--syna-dur-fast: 120ms`, `--syna-dur-slow: 200ms`, `--syna-motion-distance: 6px`를 추가한다. `motion.css`에 keyframes와 클래스를 정의하고 `main.tsx`에서 import한다. `useSoftEnter`는 `key` 변경 후 `requestAnimationFrame`에서 대상 요소에 opacity/translateY WAAPI를 실행하며, `matchMedia('(prefers-reduced-motion: reduce)')`이면 아무것도 하지 않는다. `AppShellFrame`의 `.canvas`에 훅을 연결하고 `App`에서 전체 해시 `routeKey`를 전달한다.

- [ ] **Step 4: 테스트 통과 확인**

Run: `cd /home1/SynaLogue-motion/web && npx playwright test tests/motion-skeleton.spec.ts --grep "라우트"`
Expected: PASS.

- [ ] **Step 5: 커밋**

```bash
git add web/src/styles/tokens.css web/src/styles/motion.css web/src/app/useSoftEnter.ts web/src/main.tsx web/src/app/AppShellFrame.tsx web/tests/motion-skeleton.spec.ts
git commit -m "feat(web): add route motion tokens and soft enter"
```

### Task 2: 공통 스켈레톤 프리미티브

**Files:**
- Create: `web/src/app/Skeleton.tsx`
- Create: `web/src/styles/skeleton.css`
- Modify: `web/src/main.tsx`
- Test: `web/tests/motion-skeleton.spec.ts`

**Interfaces:**
- Produces: `Skeleton`, `SkeletonText`, `SkeletonList`, `SkeletonPanel`, `SkeletonPage`
- Produces: `SkeletonProps { variant?: 'line'|'pill'|'avatar'|'rect'; width?: string|number; height?: string|number; className?: string; style?: CSSProperties }`
- Produces: `SkeletonListProps { rows?: number; avatar?: boolean; label?: string }`

- [ ] **Step 1: 스켈레톤 접근성 테스트 작성**

`SkeletonList`를 렌더링하는 라우트 fallback을 지연시켜 `role=status`의 접근 가능한 이름이 있고, 내부 `.syna-skeleton` 조각이 `aria-hidden=true`인지 확인하는 테스트를 추가한다.

- [ ] **Step 2: 테스트 실패 확인**

Run: `cd /home1/SynaLogue-motion/web && npx playwright test tests/motion-skeleton.spec.ts --grep "스켈레톤"`
Expected: FAIL, 공통 스켈레톤이 없음.

- [ ] **Step 3: 스켈레톤 구현**

`Skeleton.tsx`와 `skeleton.css`를 만든다. shimmer는 `prefers-reduced-motion: no-preference`에서만 켠다. `SkeletonPage`는 헤더, 도구줄, 목록 행을 포함한다. `main.tsx`의 세션 로딩과 `Suspense` fallback을 `SkeletonPage`로 교체한다.

- [ ] **Step 4: 테스트 통과 확인**

Run: `cd /home1/SynaLogue-motion/web && npx playwright test tests/motion-skeleton.spec.ts --grep "스켈레톤"`
Expected: PASS.

- [ ] **Step 5: 커밋**

```bash
git add web/src/app/Skeleton.tsx web/src/styles/skeleton.css web/src/main.tsx web/tests/motion-skeleton.spec.ts
git commit -m "feat(web): add shared skeleton loading primitives"
```

### Task 3: 탭·패널·버튼·대화상자 모션 적용

**Files:**
- Modify: `web/src/styles/app.css`
- Modify: `web/src/features/team/Team.tsx`
- Modify: `web/src/features/social/Social.tsx`
- Modify: `web/src/features/search/Search.tsx`
- Modify: `web/src/features/settings/UserSettings.tsx`
- Modify: `web/src/features/support/Support.tsx`
- Modify: `web/src/features/team/ServerSettings.tsx`
- Modify: `web/src/features/notes/Editor.tsx`
- Test: `web/tests/motion-skeleton.spec.ts`

**Interfaces:**
- Consumes: Task 1의 `syna-enter`, `syna-dialog-enter`, `syna-toast-enter`
- Produces: 각 탭 패널 루트의 진입 애니메이션과 기본 버튼 전환

- [ ] **Step 1: 탭 전환 모션 테스트 작성**

Team/Settings 탭을 클릭했을 때 새로 나타난 패널의 `animationName`이 `syna-enter`인지 확인하는 테스트를 추가한다.

- [ ] **Step 2: 테스트 실패 확인**

Run: `cd /home1/SynaLogue-motion/web && npx playwright test tests/motion-skeleton.spec.ts --grep "탭 모션"`
Expected: FAIL.

- [ ] **Step 3: 패널과 버튼에 모션 적용**

각 조건부 패널 루트에 `syna-enter`를 추가하고, 목록이 같은 컴포넌트로 유지되는 곳은 `key`를 부여한다. `app.css`의 기본 `button`에 background/border/color/box-shadow/transform 전환을 추가한다. `[role="dialog"]`와 워크스페이스 토스트에 대화상자/토스트 클래스를 적용한다.

- [ ] **Step 4: 테스트 통과 확인**

Run: `cd /home1/SynaLogue-motion/web && npx playwright test tests/motion-skeleton.spec.ts --grep "탭 모션"`
Expected: PASS.

- [ ] **Step 5: 커밋**

```bash
git add web/src/styles/app.css web/src/features web/tests/motion-skeleton.spec.ts
git commit -m "feat(web): smooth tab panel and control transitions"
```

### Task 4: 주요 화면에 공통 스켈레톤 적용

**Files:**
- Modify: `web/src/app/HomeView.tsx`
- Modify: `web/src/app/AppShellFrame.tsx`
- Modify: `web/src/features/notes/Editor.tsx`
- Modify: `web/src/features/notes/Extras.tsx`
- Modify: `web/src/features/team/TeamSkeleton.tsx`
- Modify: `web/src/features/team/Team.tsx`
- Modify: `web/src/features/social/Social.tsx`
- Modify: `web/src/features/search/Search.tsx`
- Modify: `web/src/features/notifications/Notifications.tsx`
- Modify: `web/src/features/catalog/Catalog.tsx`
- Modify: `web/src/features/settings/UserSettings.tsx`
- Modify: `web/src/features/workspace/Workspace.tsx`
- Modify: `web/src/features/support/Support.tsx`
- Modify: `web/src/features/team/Teamfiles.tsx`
- Modify: `web/src/features/team/Threads.tsx`

**Interfaces:**
- Consumes: Task 2의 `SkeletonList`, `SkeletonPanel`, `SkeletonPage`
- Produces: 각 로딩 분기의 텍스트 전용 표시를 레이아웃 보존 스켈레톤으로 교체

- [ ] **Step 1: 지연 API 스켈레톤 테스트 작성**

알림/검색/문서 목록 API를 지연시키고, 응답 전 `role=status` 스켈레톤이 보이며 응답 후 사라지는지 확인하는 테스트를 추가한다.

- [ ] **Step 2: 테스트 실패 확인**

Run: `cd /home1/SynaLogue-motion/web && npx playwright test tests/motion-skeleton.spec.ts --grep "지연"`
Expected: FAIL.

- [ ] **Step 3: 각 로딩 분기 교체**

텍스트 로딩 문구를 공통 스켈레톤으로 바꾼다. `TeamSkeleton`은 `Skeleton` 프리미티브를 사용하도록 정리하되 `서버 데이터를 불러오는 중...` 텍스트와 `.team-skeleton`, `.team-skeleton-stream` 클래스는 유지한다.

- [ ] **Step 4: 테스트 통과 확인**

Run: `cd /home1/SynaLogue-motion/web && npx playwright test tests/motion-skeleton.spec.ts --grep "지연"`
Expected: PASS.

- [ ] **Step 5: 커밋**

```bash
git add web/src
git commit -m "feat(web): apply skeleton loading across slow views"
```

### Task 5: 회귀 검증과 정리

**Files:**
- Modify: `web/tests/motion-skeleton.spec.ts`
- Modify: `docs/superpowers/specs/2026-12-23-motion-skeleton-design.md`

**Interfaces:**
- Consumes: Tasks 1-4의 모든 결과물
- Produces: 검증된 최종 브랜치와 갱신된 설계 문서

- [ ] **Step 1: 전체 관련 테스트 실행**

Run: `cd /home1/SynaLogue-motion/web && npm run build && npx playwright test tests/motion-skeleton.spec.ts tests/navigation.spec.ts tests/ui-ux-craft.spec.ts tests/cursor-position.spec.ts`
Expected: 모두 PASS.

- [ ] **Step 2: reduced motion·모바일 확인**

`reducedMotion: 'reduce'` 컨텍스트와 390px 뷰포트에서 테스트를 추가 실행한다. 애니메이션이 없고 가로 overflow가 없어야 한다.

- [ ] **Step 3: 설계 문서에 실제 적용 범위 기록**

적용한 파일과 의도적으로 제외한 로딩 지점을 설계 문서에 추가한다.

- [ ] **Step 4: 커밋**

```bash
git add web/tests/motion-skeleton.spec.ts docs/superpowers/specs/2026-12-23-motion-skeleton-design.md
git commit -m "test(web): cover motion and skeleton loading"
```
