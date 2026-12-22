# SynaLogue 모션·스켈레톤 로딩 설계

- 작성일: 2026-12-23
- 상태: 사용자 요청으로 즉시 구현 승인
- 대상: `web/` React 클라이언트

## 1. 의도와 이유

버튼·탭·화면 전환이 즉시 바뀌어 끊겨 보이는 문제를 없앤다. 동시에 데이터를 기다리는 동안 텍스트 한 줄만 보여 주던 자리에 실제 레이아웃을 예고하는 공통 스켈레톤을 배치해, 기다림이 "멈춤"이 아니라 "곧 채워질 화면"으로 읽히게 한다.

## 2. 목표와 비목표

### 목표
- 라우트, 탭, 목록/상세, 대화상자, 토스트의 등장을 120~200ms의 opacity/transform으로 연결한다.
- 버튼 hover/press와 탭 선택 상태에도 같은 시간·이징 체계를 적용한다.
- 공통 스켈레톤 프리미티브와 페이지/목록 변형을 만들어 느린 로딩 지점에 일관되게 적용한다.
- `prefers-reduced-motion: reduce`에서는 이동을 제거하고, 스켈레톤은 정지 상태로 유지한다.
- 로딩 전후 레이아웃 이동(CLS)을 만들지 않는다.

### 비목표
- 새 애니메이션 라이브러리 도입, 스크롤 재킹, 무한 장식 루프, 레이아웃 속성(width/height/top/left/margin) 애니메이션.
- 색상·타이포·정보 구조·백엔드 API 변경.
- 모든 텍스트까지 개별 stagger로 장식하지 않는다.

## 3. 제약

- React 19 + Vite, 기존 CSS 레이어와 `--syna-dur`, `--syna-ease`, `--syna-bg-*` 토큰을 사용한다.
- `DESIGN.md`/`PRODUCT.md`의 ENERGY 1, RHYTHM 2, MOTION 1을 유지한다. 모션은 상태와 공간 관계를 설명하는 데만 쓴다.
- `docs/ui-design.md`의 120~180ms, opacity/transform, reduced motion 0ms 원칙을 따른다.
- 키보드·스크린리더 경로를 막지 않고, 스켈레톤은 `role="status"`와 접근 가능한 로딩 이름을 제공한다.

## 4. 검토한 접근

1. **CSS keyframes + Web Animations API + 공통 스켈레톤 (채택)**
   - 기존 스택과 토큰을 그대로 쓰고 의존성이 없다. 조건부 렌더링에는 CSS 등장 클래스를, 해시 라우트 전환에는 가벼운 WAAPI를 쓴다.
2. **`motion/react` 도입**
   - exit/enter 오케스트레이션은 편하지만 새 의존성과 번들 비용이 들고, 기존 CSS 중심 코드와 이중 체계가 된다. 이번 범위에는 과하다.
3. **View Transitions API 단독**
   - 라우트 cross-fade에는 좋지만 브라우저별 차이가 있고 탭·모달·스켈레톤을 해결하지 못한다. 필요 시 후속 점진적 향상으로만 검토한다.

## 5. 모션 설계

### 토큰과 공통 클래스

- `tokens.css`에 `--syna-dur-fast: 120ms`, `--syna-dur-slow: 200ms`, `--syna-motion-distance: 6px`를 추가한다. 기존 `--syna-dur: 150ms`, `--syna-ease`를 기본으로 쓴다.
- `motion.css`에 다음을 정의한다.
  - `syna-enter`: opacity 0→1, translateY(6px)→0, 160ms.
  - `syna-enter-fade`: opacity만 120ms.
  - `syna-dialog-enter`: opacity 0→1, translateY(6px) scale(.985)→0, 180ms.
  - `syna-toast-enter`: opacity 0→1, translateY(-4px)→0, 160ms.
- 모든 keyframes는 `prefers-reduced-motion: no-preference`에서만 동작한다. 전역 reduced-motion 규칙은 유지한다.

### 적용 지점

- **라우트:** `AppShellFrame`의 `.canvas`에 `useSoftEnter(routeKey)`를 적용한다. 해시가 바뀔 때 새 화면이 6px 아래에서 올라오며 나타난다. lazy 로딩 중에는 스켈레톤이 같은 자리를 차지한다.
- **탭/조건부 패널:** Team, Social, Search, UserSettings, Support, ServerSettings의 조건부 패널 루트에 `syna-enter`를 적용한다. 같은 컴포넌트가 유지되는 목록은 `key`로 재등장을 명시한다.
- **버튼/탭:** 기본 `button`에 background/border/color/box-shadow/transform 전환을 추가하고, 기존 `:active`의 scale(.98)을 부드럽게 만든다.
- **대화상자/토스트:** `[role="dialog"]`와 워크스페이스 토스트에 `syna-dialog-enter`/`syna-toast-enter`를 적용한다. 기존 모바일 드로어·인스펙터·팝오버 애니메이션은 유지한다.

### 모션 명제

- Focal moment: 없음. Operate 화면이므로 절제된 연속성만 제공한다.
- Continuity: 라우트·탭·목록/상세 전환에서 이전/다음 위치 관계를 잃지 않게 한다.
- Feedback: 버튼 누름과 저장 결과 토스트를 즉시 인지하게 한다.
- Budget: transform/opacity만 사용하고, 상시 루프는 스켈레톤 shimmer 외에는 추가하지 않는다.

## 6. 스켈레톤 설계

### 공통 컴포넌트 (`web/src/app/Skeleton.tsx`)

- `Skeleton`: 단일 블록. `variant="line|pill|avatar|rect"`, `width`, `height`.
- `SkeletonText`: 여러 줄 텍스트. 마지막 줄 폭을 줄여 문단처럼 보이게 한다.
- `SkeletonList`: 아바타+본문 행 반복. 대화·알림·문서·검색 결과에 사용.
- `SkeletonPanel`: 제목+본문+작업 행. 설정/상세 패널에 사용.
- `SkeletonPage`: 헤더+도구줄+본문 목록. 라우트 lazy fallback과 초기 세션 확인에 사용.
- 모든 모양은 `aria-hidden="true"`이고, 루트는 `role="status"`와 `aria-label`/`sr-only` 텍스트를 가진다. 로딩 컨테이너에는 `aria-busy="true"`를 유지한다.

### 스타일 (`web/src/styles/skeleton.css`)

- `--syna-bg-muted`와 `--syna-bg-surface`로 shimmer를 만든다. 1.6s, 무한 루프는 로딩 중에만 존재한다.
- reduced motion에서는 shimmer를 끄고 정적 placeholder만 남긴다.
- 각 사용처의 실제 행 높이·간격을 맞춰 로딩 전후 이동을 막는다.

### 적용 지점

- `main.tsx`: 세션 확인, 라우트 `Suspense` fallback.
- `HomeView`: 최근 문서·공유 문서·알림·서버 목록.
- `Editor`/`Extras`: 문서 목록, 본문, 버전, 첨부, 공유, 수정 제안.
- `Team`: 기존 `TeamSkeleton`을 공통 프리미티브 기반으로 정리하고 메시지 목록에 적용.
- `Social`: 대화 목록과 메시지 목록.
- `Search`: 결과/북마크 목록.
- `Notifications`: 알림 목록.
- `Catalog`: 문서 트리.
- `UserSettings`: 설정 폼.
- `Workspace`, `Support`, `Teamfiles`, `Threads`: 각 목록/상세 로딩.

## 7. 검증

- `npm run build`(tsc + vite) 통과.
- 새 Playwright 테스트:
  - 지연된 API에서 공통 스켈레톤이 보이고, 응답 후 사라지며 레이아웃이 유지되는지.
  - 라우트/탭 전환 시 `.canvas` 또는 패널에 모션이 적용되는지.
  - `prefers-reduced-motion: reduce`에서 애니메이션이 제거되는지.
- 기존 `navigation`, `ui-ux-craft`, `cursor-position` 등 관련 테스트를 실행해 회귀를 확인한다.
- 모바일 390px에서 가로 overflow가 없는지 확인한다.

## 8. 05:30 통합

- 이 브랜치의 모션·스켈레톤 변경과 QA/QC 높음·중간 패치를 함께 검토한다.
- 모든 테스트와 CI가 통과하면 하나의 릴리스 후보로 묶고, 사용자의 05:30 지시에 따라 릴리스를 진행한다.

## 9. 구현 결과 (2026-12-23)

- `motion.css`, `skeleton.css`, `useSoftEnter.ts`, `Skeleton.tsx`를 추가하고 `main.tsx`에서 로드했다.
- 라우트는 `.canvas`의 `useSoftEnter(routeKey)`로, 탭·조건부 패널은 `syna-enter` 클래스로 연결했다. 버튼 기본 전환과 모달·토스트 진입도 추가했다.
- 스켈레톤은 세션 확인, 라우트 lazy fallback, 홈, 문서/버전/첨부/공유/제안, 팀, 대화, 검색, 알림, 정리, 설정, 워크스페이스, 지원, 파일, 스레드에 적용했다. 문서 본문 상태줄의 짧은 로딩 문구는 편집기 레이아웃 보호를 위해 유지했다.
- 새 Playwright 테스트 5건 통과: 라우트 모션, reduced motion, 탭 모션, 지연 알림 스켈레톤, 모바일 390px overflow.
- 기존 `navigation`, `ui-ux-craft`, `cursor-position` 4건 통과. 전체 Playwright 스위트는 05:30 통합 전에 재실행한다.
- `npm run build`(tsc + Vite) 통과. Impeccable detector는 변경 UI 파일에서 findings 없음.
- 네이티브 `dialog.creation-dialog`는 탭 전환 시 위치가 흔들리는 회귀가 있어 transform 진입을 제거하고, 서버 설정 탭 패널은 opacity-only `syna-enter-fade`로 조정했다.
