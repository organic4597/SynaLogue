# SynaLogue Project Vision Documentation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** GitHub README와 `docs/vision.md`에 현재 구현과 분리된 프로젝트 목표·분산형 로드맵을 게시한다.

**Architecture:** README는 관문, `docs/vision.md`는 비전·로드맵 정본으로 둔다. 기존 설계 문서는 보존하고, 문서 전용 브랜치에서 PR을 연다.

**Tech Stack:** Markdown, Mermaid, Git, GitHub CLI

**Spec:** `docs/superpowers/specs/2026-12-23-project-vision-design.md`

## Global Constraints

- 기준 브랜치는 `origin/develop`(`ae891f7`)이고 운영 릴리스는 `v0.10.2`다.
- 문서만 변경한다. 런타임 코드·DB·배포·운영 데이터는 변경하지 않는다.
- 한국어를 주 언어로 하고 README 첫머리에 짧은 영어 소개를 둔다.
- 미래 기능은 `설계 목표` 또는 `미구현`으로 표시한다.
- 코인·토큰·NFT·전역 블록체인 합의를 목표로 쓰지 않는다.
- 기존 `docs/architecture.md`, `docs/database-design.md`, `docs/features.md`를 덮어쓰지 않는다.
- `main`과 `develop`에 직접 푸시하지 않고 `docs/project-vision`에서 `develop`으로 PR을 연다.

## Review Focus

- 현재 구현과 미래 설계를 혼동하면 안 된다 — `현재/목표` 라벨과 `미구현` 표기를 검사한다.
- 논리 커뮤니티 `서버`와 물리 `노드`를 혼동하면 안 된다 — 용어 정의와 단계 1 설명을 검사한다.
- 미래 기능을 현재 기능처럼 쓰면 안 된다 — README의 현재 기능 목록과 `docs/vision.md`의 단계 0을 대조한다.
- 블록체인 비유가 토큰·합의 구현을 암시하면 안 된다 — 비목표 문구를 검사한다.
- 로컬 링크와 Mermaid가 깨지면 안 된다 — 링크 검사와 Mermaid 파서를 실행한다.

---

### Task 1: 비전·로드맵 정본 작성

**Files:**
- Create: `docs/vision.md`

**Interfaces:**
- Consumes: `docs/superpowers/specs/2026-12-23-project-vision-design.md`
- Produces: README에서 링크할 `docs/vision.md`와 12개 섹션, 현재/목표 Mermaid 2개

- [ ] **Step 1: 설계 문서의 12개 섹션을 `docs/vision.md`에 작성한다**

`North Star`, `현재 구현`, `설계 원칙`, `현재 아키텍처`, `목표 아키텍처`, `단계별 로드맵`, `서버 등록·주소 연결`, `로컬 프로젝트 실행`, `에이전트 이동성·서버 간 소통`, `분산 신뢰·신원·데이터 이동성`, `위협 모델과 안전 경계`, `열린 질문`을 포함한다.

- [ ] **Step 2: 현재/목표 Mermaid 다이어그램 2개를 추가한다**

현재는 Web/Desktop → 셀프호스트 서버 → PostgreSQL과 MCP 에이전트·LiveSync를, 목표는 두 사용자 서버·로컬 프로젝트 러너·분산 발견 계층을 그린다. 목표 그림의 모든 연결에 `설계 목표`를 표시한다.

- [ ] **Step 3: 로드맵 0~4단계와 성공 조건을 작성한다**

단계 0은 현재 구현, 단계 1은 서버 등록·주소 연결, 단계 2는 로컬 프로젝트 러너, 단계 3은 서버 간 소통·에이전트 협업, 단계 4는 분산형 플랫폼으로 한다.

- [ ] **Step 4: 문서 구조를 확인한다**

Run: `grep -n '^#' docs/vision.md`
Expected: 12개 주요 섹션과 단계 0~4가 출력된다.

- [ ] **Step 5: 커밋한다**

```bash
git add docs/vision.md
git commit -m "docs: add project vision and decentralization roadmap"
```

### Task 2: GitHub README 관문 재구성

**Files:**
- Modify: `README.md:1-35`

**Interfaces:**
- Consumes: `docs/vision.md`
- Produces: 프로젝트 첫 화면의 비전·현재/미래 요약·독자별 시작 링크

- [ ] **Step 1: 첫머리에 한 줄 비전과 짧은 영어 소개를 추가한다**

`내 서버에서 실행하고, 사람과 에이전트가 함께 일하는 분산형 협업 플랫폼`을 한국어 비전으로 사용하고, 영어는 `Your server. Your projects. Your agents.`로 시작한다.

- [ ] **Step 2: `현재 구현`과 `앞으로의 목표` 요약을 추가한다**

현재는 셀프호스팅·문서·팀·소셜·MCP 에이전트·웹/데스크톱, 목표는 서버 주소 연결·로컬 프로젝트 러너·서버 간 연합·분산 신원/데이터 이동성으로 구분한다.

- [ ] **Step 3: 독자별 시작 링크와 로드맵 링크를 추가한다**

서버 운영자는 `deploy/README.md`, 에이전트 사용자는 `tools/synalogue-mcp/README.md`, 기여자는 `docs/architecture.md`와 `CONTRIBUTING.md`로 연결한다. 로드맵은 `docs/vision.md`로 연결한다.

- [ ] **Step 4: 기존 개발·시험·배포·보안 섹션이 보존됐는지 확인한다**

Run: `grep -n '^## ' README.md`
Expected: 새 비전/로드맵 섹션과 함께 `로컬 시험`, `릴리스와 운영 배포`, `서버 전용 DB 비밀`이 존재한다.

- [ ] **Step 5: 커밋한다**

```bash
git add README.md
git commit -m "docs: present project vision on GitHub"
```

### Task 3: 문서 무결성 검증

**Files:**
- Verify: `README.md`, `docs/vision.md`

**Interfaces:**
- Consumes: Task 1·2의 문서
- Produces: PR에 첨부할 링크·Mermaid·diff 검증 결과

- [ ] **Step 1: 공백 오류를 검사한다**

Run: `git diff --check origin/develop...HEAD`
Expected: 출력 없음, 종료 코드 0.

- [ ] **Step 2: 로컬 Markdown 링크 대상을 검사한다**

Run: `python3 - <<'PY'`로 `README.md`와 `docs/vision.md`의 `](상대경로)` 링크를 추출해 파일 존재를 확인한다.
Expected: `ALL_LOCAL_DOC_LINKS_OK`.

- [ ] **Step 3: Mermaid 다이어그램을 파싱한다**

`README.md`와 `docs/vision.md`의 `mermaid` 블록을 추출해 `web/node_modules/mermaid`의 `mermaid.parse`로 검사한다.
Expected: 모든 블록 PASS, 실패 0.

- [ ] **Step 4: 현재/미래 표기를 점검한다**

Run: `grep -nE '현재|설계 목표|미구현|블록체인|토큰|코인' README.md docs/vision.md`
Expected: 미래 기능은 `설계 목표` 또는 `미구현`으로 표시되고, 토큰·코인은 비목표로만 등장한다.

### Task 4: PR 게시

**Files:**
- Publish: `docs/project-vision` branch

**Interfaces:**
- Consumes: 검증을 통과한 문서 커밋
- Produces: `develop` 대상 GitHub PR

- [ ] **Step 1: 브랜치와 커밋을 확인한다**

Run: `git status --short --branch && git log --oneline origin/develop..HEAD`
Expected: 작업 트리 clean, 문서 커밋 2개.

- [ ] **Step 2: 브랜치를 푸시한다**

Run: `git push -u origin docs/project-vision`
Expected: 원격 브랜치 생성.

- [ ] **Step 3: PR을 연다**

`gh pr create --base develop --head docs/project-vision --title "docs: add project vision and decentralization roadmap" --body-file <PR 본문>`을 실행한다. PR 본문에는 변경 내용, 이유, 검증 명령과 결과를 적는다.

- [ ] **Step 4: PR 상태를 확인한다**

Run: `gh pr view --json url,state,baseRefName,headRefName,statusCheckRollup`
Expected: PR URL과 `develop` 대상 open 상태가 확인된다. CI가 아직 실행 중이면 완료로 단정하지 않는다.