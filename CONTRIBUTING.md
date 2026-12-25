# SynaLogue 개발·운영 규칙

이 문서는 브랜치, 커밋, PR, 릴리스, 배포의 기본 규칙이다. 사람과 AI 에이전트 모두에게 적용한다. 저장소의 실제 GitHub 보호 설정은 2026-12-21에 아래 규칙에 맞춰 구성했다.

## 1. 환경과 책임

| 환경 | 역할 | 규칙 |
|---|---|---|
| `192.168.1.168:/home1/SynaLogue` | 개발·시험·빌드·패키징 | 코드 변경과 검증은 여기서 수행한다. |
| `192.168.1.101:/home1/synalogue` | 운영 | 검증된 릴리스 산출물만 재빌드 없이 설치한다. 운영 소스를 직접 수정하지 않는다. |
| GitHub `main` | 운영 가능한 정본 | 직접 푸시하지 않는다. 릴리스 태그의 기준이다. |
| GitHub `develop` | 다음 릴리스 통합 | 일반 기능·수정 PR의 기본 대상이다. |

운영 DB·계정·세션·설정·비밀은 보존한다. `/home1/novel_collector` 등 다른 운영 서비스는 이 저장소의 작업 범위가 아니다.

## 2. 브랜치 모델

```text
feature/fix/... ──PR(squash)──▶ develop ──"릴리즈 해" PR(merge commit)──▶ main ──▶ Release ──▶ 101
hotfix/x.y.z ─────PR(merge commit)───────────────────────────────────────▶ main
                                 develop ◀──────── PR(hotfix 동기화) ───────┘
```

| 브랜치 | 분기 원점 | 병합 대상 | 용도 |
|---|---|---|---|
| `main` | — | — | 항상 배포 가능한 운영 정본 |
| `develop` | `main` | `main` | 다음 릴리스가 쌓이는 곳 |
| `feature/<이름>` | `develop` | `develop` | 새 기능 |
| `fix/<이름>` | `develop` | `develop` | 일반 결함 수정 |
| `refactor/<이름>` | `develop` | `develop` | 동작 보존 구조 개선 |
| `docs/<이름>` | `develop` | `develop` | 문서 |
| `chore/<이름>` | `develop` | `develop` | 빌드·도구·유지보수 |
| `hotfix/x.y.z` | `main` | `main` | 운영 긴급 수정 |

`release/x.y.z` 브랜치와 릴리스 후 `main` → `develop` 되병합 PR은 만들지 않는다. `main`에 직접 들어간 핫픽스만 `develop`에 동기화한다.

브랜치 이름은 짧은 영문 소문자와 하이픈을 쓴다. 예: `feature/note-share`, `fix/websocket-origin`, `refactor/backend-modules`.

## 3. 반드시 지킬 규칙

1. `main`과 `develop`에 직접 푸시하지 않는다. 항상 작업 브랜치에서 PR을 연다.
2. 브랜치는 작고 짧게 유지한다. 한 PR은 하나의 목적만 가진다.
3. PR의 필수 CI 검사 이름은 `test`다. 통과 전에는 병합하지 않는다.
4. `main`은 최신 기준 브랜치와 동기화된 상태에서만 병합한다.
5. 공유 브랜치를 force-push하거나 삭제하지 않는다. 공개 이력을 고쳐야 하면 `revert`를 쓴다.
6. 병합이 끝난 작업 브랜치는 삭제한다. GitHub의 자동 브랜치 삭제를 사용한다.
7. 비밀·토큰·실제 사용자 자료를 커밋하지 않는다. `.env`, 운영 설정, 로컬 에이전트 파일은 제외한다.
8. `git add -A`를 쓰지 말고 파일을 명시적으로 스테이징한다. 다른 사람이나 에이전트의 변경을 섞지 않는다.

## 4. PR과 병합 방식

PR을 열 때 `.github/pull_request_template.md`의 항목을 채운다.

- `feature/*`, `fix/*`, `refactor/*`, `docs/*`, `chore/*` → `develop`: **Squash and merge**
- `develop`, `hotfix/*` → `main`: **Create a merge commit**
- `main`의 핫픽스를 `develop`에 동기화할 때도 **Create a merge commit**
- Rebase merge는 사용하지 않는다. 로컬 작업 브랜치를 정리할 때만 `rebase`를 쓰고, 공유 브랜치에는 force-push하지 않는다.

현재는 1인 개발·에이전트 운영이므로 필수 승인 수는 0이지만, PR과 CI는 필수다. 협업자가 늘면 `main`과 `develop`의 필수 승인을 1명 이상으로 올린다.

## 5. 커밋 메시지

Conventional Commits를 사용한다.

```text
<type>(<scope>): <subject>

[본문: 무엇보다 왜 바꿨는지]

[꼬리말: Closes #123, BREAKING CHANGE 등]
```

| 타입 | 용도 |
|---|---|
| `feat` | 새 기능 |
| `fix` | 결함 수정 |
| `refactor` | 동작을 바꾸지 않는 구조 개선 |
| `test` | 시험 추가·수정 |
| `docs` | 문서 |
| `style` | 포맷만 변경 |
| `perf` | 성능 개선 |
| `ci` | CI/CD |
| `chore` | 기타 유지보수 |
| `revert` | 되돌리기 |

제목은 명령형으로 짧게 쓴다. 포맷 전용 커밋과 로직 변경을 섞지 않는다. 대규모 이동은 `git mv`를 사용해 이력을 보존한다.

## 6. 릴리스와 핫픽스

### 일반 릴리스

작업 PR은 `develop`에 쌓아 둔다. 사용자가 **"릴리즈 해"** 라고 말하면, 그 한 번의 지시가 아래 1–5단계(운영 배포 포함)를 승인한다. 그 지시 없이는 `main` 병합·릴리스·배포를 하지 않는다.

1. `develop` → `main` PR을 열고 CI `test` 통과 후 **merge commit**으로 병합한다.
2. 그 merge commit의 `main` CI가 성공할 때까지 기다린다.
3. `Release` 워크플로를 실행한다. CI가 그 커밋에서 패키지를 빌드하고 태그·GitHub Release·해시를 게시한다. 로컬에서 만든 패키지는 게시하지 않는다.

   ```sh
   git fetch origin
   gh workflow run release.yml --ref main \
     -f version=vX.Y.Z -f commit="$(git rev-parse origin/main)" -f notes="$(cat notes.md)"
   ```

4. 101에서 `deploy.py`를 실행한다(`deploy/README.md`). 새 마이그레이션이 있으면 전환 전에 멈추며 사람이 결정한다.
5. 배포 결과(버전, 확인 결과, 남은 문제)를 보고한다.

`Release` 워크플로는 `main`의 현재 커밋이 아니거나, 그 커밋의 `main` CI가 성공하지 않았거나, 태그가 이미 있으면 게시하지 않는다.

### 운영 긴급 수정

1. `main`에서 `hotfix/x.y.z`를 만든다.
2. 최소 수정과 회귀 시험을 넣고 `main`으로 PR을 연다.
3. CI 통과 후 merge commit으로 병합하고, 위 2–5단계로 패치 릴리스와 배포를 한다.
4. `main`을 `develop`에 PR로 동기화한다.

운영 배포는 사용자의 명시적 승인 없이 수행하지 않는다("릴리즈 해"가 그 승인이다). DB 자동 복원은 하지 않으며, 코드 롤백 경로와 최신 검증 백업을 먼저 확인한다.

## 7. GitHub 보호 설정

`main`과 `develop`에 다음을 적용한다.

- PR 필수, CI `test` 필수 (`test`는 모든 CI 작업이 성공해야 통과하는 집계 작업)
- `main`: 기준 브랜치 최신화 요구는 끈다. 되병합이 없으므로 `develop`은 이전 릴리스의 merge commit을 갖지 않으며, 병합 후의 `main`은 CI가 다시 검증한다
- force-push·브랜치 삭제 금지
- stale review 해제, 대화 해결 필수
- 관리자에게도 같은 규칙 적용
- 병합 후 head 브랜치 자동 삭제
- Squash merge와 merge commit만 허용

보호 규칙을 긴급히 바꿔야 하면 이유와 변경 내용을 기록하고, 작업 후 즉시 복구한다.

## 8. 에이전트 작업 규칙

- 구현과 테스트/QA를 분리한다. 현재 분담은 **Gemini 구현, OpenCode 테스트·QA/QC**다.
- 구현자는 각 작업의 커밋 SHA를 남기고, QA 담당자는 실제 명령과 결과를 근거로 통과 여부를 회신한다.
- QA를 통과하지 않은 브랜치를 `main`에 병합하거나 릴리스하지 않는다.
- 운영 배포·릴리스·브랜치 보호 변경은 사용자의 명시적 승인 없이 하지 않는다.
- 상대 에이전트가 작업 중인 브랜치나 worktree를 덮어쓰지 않는다. 별도 worktree를 사용한다.
