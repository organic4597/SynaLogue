# 에이전트 한 줄 연결 (2026-12-25)

## 문제
헤드리스 서버의 에이전트를 OAuth로 붙이려면 `127.0.0.1` 콜백 주소를 손으로 옮겨야 한다. 등록 코드 방식은 토큰 교환과 설정 편집이 수작업이고, 안내하던 설정 JSON은 코드를 설정 파일에 넣었다.

## 결정
- `tools/synalogue-mcp/index.mjs` 한 파일에 stdio 어댑터와 `connect`/`remove`를 둔다. 해시 하나로 검증한다.
- 서버가 `GET /agent/synalogue-mcp.mjs`, `GET /agent/synalogue-skill.md`를 바이너리에 포함해 제공한다(`include_str!`).
- 에이전트 화면에는 "에이전트 연결" 버튼만 두고, 4단계 팝업(에이전트 → 방법·기한 → 실행 → 확인)에 MCP 주소·명령·다운로드·안내를 모은다.
- 사용 기한은 연결 시점부터의 고정 만료(30/90/180/365/무제한). 마이그레이션 0036이 `lifetime_days`와 만료를 이어받는 트리거를 더한다(가산적). 기존 연결은 30일 유휴 만료 그대로.
- 보안 검토 반영: 토큰 파일에 대상(url·server_id·agent_id)을 기록해 다른 대상이면 거절, OAuth 승인도 코드 재발급처럼 이전 연결을 즉시 폐기, 발급·폐기는 에이전트 행 잠금으로 직렬화, `sha256sum`이 없으면 `shasum -a 256`.
- OAuth의 기한은 승인 화면에서 고른다. 팝업은 승인 요청을 시작하지 않기 때문이다.
- 명령은 `curl -o` → `sha256sum -c` → `node` 순서다. `curl | sh`는 쓰지 않는다. 해시는 전송 손상·바꿔치기를 막지만, 해시를 주는 SynaLogue 서버 자체가 장악된 경우는 막지 못한다.
- **등록 코드는 명령에 넣지 않고 숨김 프롬프트(또는 stdin)로 받는다.** 붙여넣기가 한 번 늘지만 셸 기록·프로세스 목록에 남지 않는다. argv의 코드는 거절한다.
- 토큰은 `~/.config/synalogue-mcp/<name>.json`(0600)에만 둔다. 클라이언트 설정에는 URL과 파일 경로만 둔다.
- 설정은 일반 JSON으로 읽히는 경우만 고친다. 백업 후 원자적으로 쓰고, 심볼릭 링크·권한·다른 항목을 보존한다. 코드 소비 전에 설정을 먼저 검사한다.
- 형식 근거: OpenCode V2 <https://opencode.ai/docs/mcp-servers>, <https://opencode.ai/docs/skills>; Antigravity <https://antigravity.google/docs/mcp>, <https://antigravity.google/docs/customization-discovery>. 둘 다 확인되어 직접 쓴다. 그 밖의 클라이언트는 `print`.

## 토큰 회전 경쟁
`do_refresh_token`은 토큰 행을 `FOR UPDATE`로 잠근다. 같은 refresh token의 두 번째 요청은 기다린 뒤 `rotated_at`을 보고 **세션 전체를 회수**한다. 토큰 파일을 공유하는 어댑터 여러 개(OpenCode는 디렉터리마다 로컬 서버를 띄울 수 있다), 또는 메모리에 옛 토큰을 든 프로세스가 이를 일으킨다.

수정(클라이언트만): `<tokenFile>.lock` 배타 생성 → 파일 재읽기(다른 프로세스가 회전했으면 그 토큰 사용) → 갱신 → 임시 파일+rename 저장. 죽은 소유자의 잠금은 회수한다. 토큰 파일이 환경변수보다 우선한다. 갱신 중 종료 신호는 저장 뒤로 미룬다.

남는 한계: 서버가 회전한 뒤 응답이 유실되면(네트워크 단절, `kill -9`) 다음 갱신이 재사용으로 판정되어 세션이 회수되고, 재발급이 아니라 새 등록이 필요하다. 없애려면 서버에 짧은 재사용 유예가 필요하며 이번 범위가 아니다.

## 검증
- `web/tests/agent-connect-cli.spec.ts`: 서버의 회전·회수 규칙을 흉내 낸 서버로 CLI와 동시성.
- `web/tests/mcp-adapter.spec.ts`: 실제 서버에서 여러 프로세스 동시 갱신, 제공 파일 일치.
- `web/tests/agent-connect-ui.spec.ts`: 연결 방법 화면, 복사한 명령을 실제로 실행, 360px·데스크톱.
