---
title: SynaLogue PostgreSQL 상세 설계
aliases: [시날로그 DB 설계]
tags: [synalogue, public-note, postgresql, 데이터베이스]
---
# SynaLogue PostgreSQL 상세 설계

상태: 설계안. 2026-12-20 기준이며 개발 환경의 격리 DB에서 검증하기 전이다. 서버 DB는 PostgreSQL로 확정했다. 첫 구현은 하나의 PostgreSQL에 여러 서버를 저장하고, 서버별 스키마·DB 분리는 하지 않는다. 계정별 워크스페이스는 권한 경계가 아니므로 `workspace_id`를 업무 테이블에 넣지 않는다.

## 1. 목표와 원칙

| 목표 | 설계 원칙 |
|---|---|
| 범용성 | 계정 단위 자료와 서버 단위 자료를 분리하고, 프로젝트·채널·문서·작업·공유가 같은 ID와 권한 경로를 사용한다. 후속 에이전트도 같은 테이블과 명령을 쓴다 |
| 안정성 | 복합 FK로 서버 소속을 강제하고, 불변 버전·단일 편집 임대·fencing·멱등 키·outbox를 한 트랜잭션에서 처리한다 |
| 확장성 | 처음에는 단일 서버·단일 DB로 시작한다. 큐 소비자·검색·첨부 저장소를 분리할 수 있게 경계를 두고, 실제 병목이 확인된 테이블만 파티션한다 |
| 보안 | Rust 정책 검사가 1차, PostgreSQL RLS가 2차다. 클라이언트가 DB에 직접 접속하지 않으며, 앱 역할로 직접 SQL을 실행해도 다른 서버·개인 자료가 보이지 않아야 한다 |

기본 부하 목표는 노트 1만·메시지 10만, 스트레스 목표는 노트 5만·메시지 50만이다. 이는 시험 데이터 규모이며 성능 보증이 아니다. 측정 전에는 처리량·지연 수치를 주장하지 않는다.

## 2. 공통 규칙

- 모든 외부 노출 ID는 애플리케이션에서 생성한 **UUIDv7** `uuid`다. 시간순 정렬과 B-tree 지역성을 얻고, 로그인 제공자·서버 주소·문서 경로와 ID를 분리한다. 메시지 순번·outbox 순번처럼 DB 내부 순서가 필요한 곳만 `bigint`를 쓴다.
- 물리 테이블은 복수형 `snake_case`, 스키마는 `app`을 사용한다. `public` 스키마 권한은 회수한다. 개념 문서의 `Message`·`Task`는 물리 테이블에서 `channel_messages`·`conversation_messages`·`tasks`로 나뉜다.
- 시각은 `timestamptz` UTC, 문자열은 `text`, 불리언은 `boolean`, 금액이 아닌 바이트 수는 `bigint`다. `varchar(255)`와 부동소수점 용량 계산을 쓰지 않는다.
- 모든 변경 테이블은 `created_at`·`updated_at`을 갖고, 동시 수정이 있는 행은 `version bigint`를 증가시킨다. 삭제는 `deleted_at`·`purge_after`로 표시하고 실제 제거는 정리 작업이 한다.
- 핵심 속성을 EAV나 임의 JSONB로 흩지 않는다. JSONB는 외부 이벤트 payload·사용자 화면 설정·작업 payload처럼 스키마가 자주 바뀌는 부가 정보에만 쓴다. 권한·소유·순번·상태·용량은 일반 컬럼과 제약으로 표현한다.
- 서버 소유 테이블은 `server_id`를 필수로 갖고 `(server_id, id)`를 UNIQUE로 둔다. 자식은 `(server_id, parent_id)` 복합 FK로 같은 서버의 부모만 참조한다.
- DB 역할은 `synalogue_migrator`(DDL·소유), `synalogue_app`(API·DML, `NOBYPASSRLS`), `synalogue_worker`(큐·정리), `synalogue_security`(보안 정의 함수 소유, 로그인 불가), `synalogue_backup`(백업)으로 나눈다. 앱 역할은 테이블 소유자가 아니다.

### 복합 소속 FK 예시

```sql
CREATE TABLE app.projects (
  id uuid PRIMARY KEY,
  server_id uuid NOT NULL REFERENCES app.servers(id),
  name text NOT NULL,
  visibility text NOT NULL CHECK (visibility IN ('server_all', 'restricted')),
  storage_quota_bytes bigint NOT NULL CHECK (storage_quota_bytes > 0),
  storage_used_bytes bigint NOT NULL DEFAULT 0 CHECK (storage_used_bytes >= 0),
  default_channel_id uuid,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  created_by uuid NOT NULL REFERENCES app.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  deleted_at timestamptz,
  purge_after timestamptz,
  UNIQUE (server_id, id)
);

CREATE TABLE app.channels (
  id uuid PRIMARY KEY,
  server_id uuid NOT NULL,
  project_id uuid,
  owner_scope text NOT NULL CHECK (owner_scope IN ('server', 'project')),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('chat', 'announcement', 'forum')),
  purpose text NOT NULL DEFAULT '',
  last_seq bigint NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  purge_after timestamptz,
  UNIQUE (server_id, id),
  FOREIGN KEY (server_id) REFERENCES app.servers(id),
  FOREIGN KEY (server_id, project_id) REFERENCES app.projects(server_id, id),
  CHECK (
    (owner_scope = 'server' AND project_id IS NULL)
    OR (owner_scope = 'project' AND project_id IS NOT NULL)
  )
);
```

`projects.visibility`에는 DB 기본값을 두지 않는다. 생성 API가 사용자의 명시적 선택을 받지 않으면 삽입하지 않는다. `external_sharing`은 기본 `blocked`이며 서버 전체 공개 프로젝트는 생성 시 `allowed`, 제한 프로젝트는 `blocked`로 둔다. 제한 프로젝트의 `allowed` 전환은 서버 관리자만 할 수 있고 변경 이력을 남긴다. `default_channel_id`는 프로젝트·기본 채널·멤버를 한 트랜잭션에서 만든 뒤 갱신하고, 두 테이블 생성 후 `FOREIGN KEY(server_id,default_channel_id) REFERENCES channels(server_id,id) DEFERRABLE INITIALLY DEFERRED`를 추가한다.

## 3. 테이블 구성

아래는 논리·물리 설계의 기준이다. `FK`는 복합 FK를 포함하며, 실제 마이그레이션에서는 모든 FK 열에 인덱스를 만든다. 목록에 없는 `updated_at`·`deleted_at`·`purge_after`는 필요한 테이블에 공통 적용한다.

### 3.1 계정·인증·개인 설정

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `users` | `id PK`, `email?`, `password_hash?`, `state`, `created_at`, `deleted_at?` | 로그인 비공개 정보. `UNIQUE(lower(email))`. `state IN ('active','suspended','deleted')`. 영구 삭제 시 ID만 tombstone으로 남기고 이메일·비밀번호는 NULL |
| `user_profiles` | `user_id PK/FK`, `username`, `display_name`, `avatar_url?`, `status_message?` | 공개 가능한 프로필만 분리. `UNIQUE(lower(username))`. 정확한 사용자명 검색 인덱스 |
| `user_private_settings` | `user_id PK/FK`, `friend_request_scope`, `message_scope`, `theme`, `locale`, `home_sections_json`, `nav_json` | 본인만 조회·수정. 화면 설정은 JSONB 허용 |
| `user_presence` | `user_id PK/FK`, `state`, `custom_status?`, `updated_at` | 친구·공통 서버 회원에게만 보이도록 RLS 적용 |
| `auth_identities` | `id PK`, `user_id FK`, `provider`, `provider_subject`, `verified_email?`, `created_at` | `UNIQUE(provider, provider_subject)`, `(user_id)`. 비밀번호는 `users`에만 둠 |
| `auth_sessions` | `id PK`, `user_id FK`, `token_hash`, `csrf_hash`, `expires_at`, `revoked_at?`, `last_seen_at` | `UNIQUE(token_hash)`. 활성 세션 `(user_id) WHERE revoked_at IS NULL` |
| `signup_invites` | `id PK`, `code_hash`, `max_uses`, `used_count`, `expires_at`, `revoked_at?`, `created_by` | `UNIQUE(code_hash)`, `CHECK(used_count <= max_uses)` |
| `signup_invite_redemptions` | `invite_id`, `user_id`, `redeemed_at` | PK `(invite_id,user_id)`. 초대 행 잠금과 함께 사용 횟수 증가 |
| `support_access_grants` | `id PK`, `requester_id`, `operator_id`, `reason`, `expires_at`, `revoked_at?`, `created_at` | `CHECK(expires_at <= created_at + interval '24 hours')`. 활성 `(operator_id,expires_at) WHERE revoked_at IS NULL` |
| `support_access_targets` | `grant_id`, `target_type`, `target_id` | PK `(grant_id,target_type,target_id)`. 상위 범위가 아닌 구체 자료만 등록 |
| `service_operators` | `user_id PK/FK`, `role`, `created_at` | `role IN ('owner','operator')`. 운영자 여부는 일반 서버 역할과 분리하고 본인만 조회 |

로그인 전 세션 조회와 초대 가입은 임의 테이블 조회 권한을 주지 않고, 입력값을 검증하는 `SECURITY DEFINER` 함수로 처리한다. 함수는 필요한 행만 반환하고 비밀번호·토큰 원문은 저장하지 않는다.

계정 영구 삭제 시 `users` 행을 지우지 않고 `state='deleted'`로 바꾼다. 팀 기록의 `created_by`·`author_id` FK를 보존하기 위해서다. 이메일·비밀번호·`auth_identities`·세션·프로필·개인 설정·개인 문서·초안은 삭제하고, 서버 멤버십은 `left`, 미완료 작업 담당자는 해제한다. 친구·차단·개인 대화 멤버십은 종료하고 팀 화면에는 `삭제된 사용자`로 표시한다.

### 3.2 서버·멤버십·역할·개인 분류

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `servers` | `id PK`, `name`, `owner_id FK`, `state`, `storage_quota_bytes`, `storage_used_bytes`, `storage_reserved_bytes`, `quota_warned_at?`, `closed_at?`, `purge_after?` | 서버가 소유·권한·기능·용량의 단위. 기본 총용량 10GB(10,000,000,000바이트). `(purge_after) WHERE state='closing'` |
| `server_members` | `server_id`, `user_id`, `state`, `joined_at`, `left_at?` | PK `(server_id,user_id)`. 활성 `(user_id,server_id) WHERE state='active'` |
| `server_roles` | `server_id`, `id`, `name`, `is_system`, `description?` | PK `(server_id,id)`, `UNIQUE(server_id,name)` |
| `server_role_permissions` | `server_id`, `role_id`, `permission_key` | PK `(server_id,role_id,permission_key)`, 복합 FK. 권한 키는 코드의 열거형과 대조 |
| `server_member_roles` | `server_id`, `user_id`, `role_id` | PK `(server_id,user_id,role_id)`. 멤버·역할 모두 복합 FK |
| `server_permission_overrides` | `server_id`, `user_id`, `permission_key`, `effect` | PK `(server_id,user_id,permission_key)`. `effect IN ('allow','deny')`, deny 우선 |
| `server_ownership_transfers` | `id PK`, `server_id`, `from_user_id`, `to_user_id`, `reauth_at`, `accepted_at?`, `expires_at`, `cancelled_at?` | 미완료 이전은 서버당 하나. 수락 시 `servers.owner_id`와 함께 갱신 |
| `server_invites` | `id PK`, `server_id`, `code_hash`, `max_uses`, `used_count`, `expires_at`, `revoked_at?` | 서버 가입 초대. 가입과 초대 수락을 구분 |
| `server_invite_roles` | `server_id`, `invite_id`, `role_id` | PK `(server_id,invite_id,role_id)`. 초대 시 부여할 역할을 배열이 아닌 FK로 보존 |
| `server_features` | `server_id`, `feature_key`, `enabled`, `config_json`, `updated_by`, `updated_at` | PK `(server_id,feature_key)`. 후속 에이전트·총괄·예약 기능의 서버별 스위치 |
| `server_storage_policies` | `server_id PK/FK`, `max_file_bytes`, `max_files_per_message`, `allowed_mime_json`, `updated_by`, `version` | 기본 100MB(100,000,000바이트)·10개. 허용 형식은 서버별 설정 |
| `user_workspaces` | `id PK`, `owner_user_id FK`, `name`, `sort_key`, `created_at`, `updated_at` | 계정별 서버 분류함. `(owner_user_id,sort_key)` |
| `user_workspace_items` | `workspace_id`, `owner_user_id`, `server_id`, `sort_key`, `added_at` | PK `(workspace_id,server_id)`. 분류 소유자와 서버 멤버십을 함께 검사. 분류 삭제가 서버에 영향 없음 |

`user_workspace_items`는 `(workspace_id, owner_user_id)`와 `(server_id, owner_user_id)`를 각각 검증하는 복합 FK를 둔다. 이를 위해 `user_workspaces`는 `UNIQUE(id,owner_user_id)`, `server_members`는 `UNIQUE(server_id,user_id)`를 제공한다. 한 서버를 한 계정의 여러 분류에 중복 배치할지는 UI 설정으로 제한할 수 있으나, 권한에는 영향이 없다.

### 3.3 프로젝트·채널·스레드

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `projects` | `server_id`, `id`, `name`, `visibility`, `external_sharing`, `storage_quota_bytes`, `storage_used_bytes`, `storage_reserved_bytes`, `default_channel_id?`, `state`, `created_by` | `UNIQUE(server_id,id)`. 모든 프로젝트에 양수 quota 필수. `external_sharing IN ('blocked','allowed')`. `(server_id,state)` |
| `project_members` | `server_id`, `project_id`, `user_id`, `effect`, `added_by`, `created_at` | PK `(server_id,project_id,user_id)`. 제한 프로젝트의 명시적 허용·거부 |
| `project_role_access` | `server_id`, `project_id`, `role_id`, `effect` | PK `(server_id,project_id,role_id)`. 역할 기반 허용·거부 |
| `channels` | `server_id`, `id`, `project_id?`, `owner_scope`, `kind`, `name`, `purpose`, `last_seq`, `state` | 서버 공용·프로젝트 채널을 같은 구조로 저장. `(server_id,project_id,state)` |
| `channel_members` | `server_id`, `channel_id`, `user_id`, `effect`, `invited_by`, `created_at` | 제한 채널의 회원별 허용·거부 |
| `project_channel_refs` | `server_id`, `project_id`, `channel_id`, `created_by`, `created_at` | PK `(server_id,project_id,channel_id)`. 프로젝트와 채널 모두 같은 서버인지 복합 FK로 강제 |
| `threads` | `server_id`, `id`, `channel_id`, `root_message_id`, `title?`, `state`, `next_thread_seq`, `pinned_at?`, `resolved_at?` | `UNIQUE(server_id,id)`, `UNIQUE(root_message_id)`. `(server_id,channel_id,state)` |
| `channel_messages` | `server_id`, `id`, `channel_id`, `seq`, `thread_id?`, `thread_seq?`, `reply_to_id?`, `author_id`, `author_type`, `body_md`, `version`, `edited_at?`, `deleted_at?` | `UNIQUE(channel_id,seq)`, `UNIQUE(server_id,id)`. 본문 조회 `(channel_id,seq DESC)`, 답글 `(thread_id,thread_seq)` |
| `channel_message_revisions` | `server_id`, `id`, `message_id`, `version`, `body_md`, `editor_id`, `created_at` | `UNIQUE(server_id,message_id,version)`. 앱 역할은 UPDATE·DELETE 불가 |
| `channel_read_cursors` | `server_id`, `channel_id`, `user_id`, `last_read_seq`, `updated_at` | PK `(server_id,channel_id,user_id)`. `GREATEST`로만 전진 |
| `thread_read_cursors` | `server_id`, `thread_id`, `user_id`, `last_read_seq`, `updated_at` | PK `(server_id,thread_id,user_id)`. 채널 읽음과 분리 |

채널 이름 중복은 `owner_scope`와 `project_id`가nullable이므로 일반 UNIQUE만으로 막지 않는다. `COALESCE(project_id, '00000000-0000-0000-0000-000000000000')`를 포함한 표현식 UNIQUE 인덱스를 `deleted_at IS NULL` 조건으로 만든다.

루트 메시지와 스레드는 순환 참조다. 루트 메시지를 `thread_id=NULL`로 삽입 → 스레드 삽입 → 루트 메시지의 `thread_id` 갱신 순서로 한 트랜잭션에서 처리하고, `threads.root_message_id`와 `channel_messages.thread_id`에는 지연 가능 FK를 둔다. 답글은 `thread_id`와 `thread_seq`를 갖고 채널 `seq`도 함께 받는다. 채널 본문은 루트 메시지만 시간순으로 보여주고 답글은 스레드에서 읽는다.

### 3.4 친구·개인/그룹 대화

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `friend_requests` | `id PK`, `sender_id`, `recipient_id`, `state`, `created_at`, `decided_at?` | 대기 요청은 같은 두 사람 사이에 하나. `(recipient_id,state,created_at)` |
| `friendships` | `user_low_id`, `user_high_id`, `created_at` | PK `(user_low_id,user_high_id)`, `CHECK(user_low_id < user_high_id)`. 삭제 시 행 제거 |
| `user_blocks` | `blocker_id`, `blocked_id`, `created_at` | PK `(blocker_id,blocked_id)`. 친구 관계와 독립 |
| `conversations` | `id PK`, `created_by`, `last_seq`, `audience_version`, `created_at`, `archived_at?` | 개인·그룹을 구분하지 않는 계정 단위 대화방 |
| `conversation_members` | `conversation_id`, `user_id`, `epoch`, `join_seq`, `left_seq?`, `state`, `invited_by?`, `joined_at`, `left_at?` | PK `(conversation_id,user_id,epoch)`. 활성 행은 `(conversation_id,user_id) WHERE left_seq IS NULL`로 하나만 허용 |
| `conversation_invites` | `id PK`, `conversation_id`, `inviter_id`, `invitee_id`, `state`, `is_message_request`, `request_message_id?`, `created_at`, `decided_at?` | 대기 초대는 방·수신자당 하나. 메시지 요청은 수락 전 텍스트 한 건만 연결 |
| `conversation_messages` | `id PK`, `conversation_id`, `seq`, `audience_version`, `author_id`, `body_md`, `version`, `reply_to_id?`, `created_at`, `edited_at?`, `deleted_at?` | `UNIQUE(conversation_id,seq)`. `(conversation_id,seq DESC)` |
| `conversation_message_revisions` | `id PK`, `conversation_id`, `message_id`, `version`, `body_md`, `editor_id`, `created_at` | `UNIQUE(conversation_id,message_id,version)`. 불변 이력 |
| `conversation_read_cursors` | `conversation_id`, `user_id`, `last_read_seq`, `updated_at` | PK `(conversation_id,user_id)`. 단조 증가 |

메시지 요청은 수락 전 텍스트 한 건만 연결하며 첨부 참조를 만들 수 없게 트리거로 막는다. 요청 수신자의 RLS 예외는 `conversation_invites.request_message_id = conversation_messages.id`, `invitee_id = current_user`, `state='pending'`, `is_message_request=true`를 모두 만족하는 SELECT에만 적용하고 첨부·미리보기·읽음에는 적용하지 않는다. 메시지 요청을 수락하면 `join_seq`를 요청 메시지의 `seq`로 둔다. 일반 초대는 수락 시점의 `conversations.last_seq + 1`을 `join_seq`로 둔다. 재입장은 `epoch`를 증가시키고 새 `join_seq`를 기록한다. 조회는 **최신 epoch 한 개**만 사용하므로 이전 참여 기간의 메시지도 다시 열리지 않는다. `left_seq`는 감사·정합성 검사용으로 보존한다.

### 3.5 문서·경로·버전·임대·초안

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `vaults` | `id PK`, `server_id?`, `owner_user_id?`, `project_id?`, `approval_required`, `created_at` | 개인 또는 서버·프로젝트 보관함. `CHECK`로 개인과 서버 소속을 배타적으로 지정 |
| `vault_entries` | `id PK`, `vault_id`, `parent_entry_id?`, `entry_type`, `name`, `note_id?`, `deleted_at?`, `purge_after?` | 폴더·문서 트리. 같은 부모 아래 활성 이름 중복 금지. 경로는 권한 판정에 쓰지 않음 |
| `notes` | `id PK`, `server_id?`, `vault_id`, `current_revision_id?`, `current_path`, `lock_version`, `created_by`, `created_at`, `updated_at`, `deleted_at?`, `purge_after?` | `UNIQUE(server_id,id)`. `current_path`는 표시용 비정규화이며 권한은 vault·project·grant로 판정 |
| `note_revisions` | `id PK`, `server_id?`, `note_id`, `revision_no`, `virtual_path`, `body_md`, `sha256`, `byte_size`, `actor_id`, `actor_type`, `source_refs_json`, `created_at` | `UNIQUE(note_id,revision_no)`, `UNIQUE(note_id,id)`. 본문·해시·경로를 불변 보관 |
| `note_edit_leases` | `id PK`, `server_id?`, `note_id`, `holder_user_id`, `holder_session_id`, `tab_id`, `fencing bigint`, `base_revision_id`, `acquired_at`, `renewed_at`, `expires_at`, `idle_deadline`, `released_at?`, `release_reason?` | 활성 임대 하나. `(note_id) WHERE released_at IS NULL` 부분 UNIQUE |
| `user_drafts` | `id PK`, `user_id`, `target_type`, `target_id?`, `server_id?`, `project_id?`, `client_draft_id`, `body_md`, `metadata_json`, `created_at`, `updated_at`, `expires_at` | 미전송 메시지·미생성 문서. `UNIQUE(user_id,client_draft_id)`, `(expires_at)`, `CHECK(expires_at > updated_at AND expires_at <= updated_at + interval '30 days')`. 본인만 접근 |
| `note_change_proposals` | `id PK`, `server_id?`, `note_id`, `kind`, `base_revision_id`, `base_sha256`, `unified_diff?`, `proposed_body_md?`, `origin_plugin_id?`, `taint_flags`, `status`, `created_by`, `created_at`, `expires_at?` | 검토·충돌·일괄 변경안. `kind='conflict'`인 복구본은 `expires_at=NULL`로 두고 해결·삭제 전까지 보존 |
| `approvals` | `id PK`, `server_id?`, `proposal_id`, `approver_id`, `decision`, `reason?`, `policy_version`, `decided_at` | `UNIQUE(proposal_id,approver_id)`. 승인도 현재 권한과 기준 버전을 다시 검사 |
| `note_links` | `id PK`, `source_note_id`, `source_revision_id`, `target_note_id?`, `raw_target`, `link_kind` | 확정 링크와 미해결 링크를 구분. `(target_note_id)`, `(source_note_id)` |
| `note_properties` | `server_id?`, `note_id`, `revision_id`, `key`, `value_json` | PK `(note_id,revision_id,key)`. 현재·과거 revision에서 파생한 검색용 속성. 원문 YAML이 정본 |

`note_revisions.body_md`는 UTF-8 원문을 정규화하지 않고 저장한다. 가져오기에서 UTF-8이 아닌 파일은 변환 동의를 받거나 거부한다. `sha256`은 원문 UTF-8 바이트의 32바이트 해시이며 `octet_length(sha256)=32`를 검사한다. `byte_size`와 함께 무편집 왕복을 검증한다.

`notes.current_revision_id`는 순환 참조를 피하기 위해 nullable로 시작한다. 새 문서 생성 시 `notes` 삽입 → 첫 `note_revisions` 삽입 → `current_revision_id` 갱신을 한 트랜잭션에서 수행하고, `(note_id,current_revision_id) → note_revisions(note_id,id)` 지연 가능 FK를 둔다. 활성 편집 임대에는 `UNIQUE(note_id,fencing)`도 둔다. `note_revisions`의 앱 역할 UPDATE·DELETE 권한을 회수하고, 복원도 새 revision으로 기록한다.

### 3.6 첨부와 용량

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `attachments` | `id PK`, `server_id?`, `project_id?`, `owner_user_id`, `storage_key`, `original_name`, `mime_type`, `byte_size`, `sha256`, `state`, `created_at`, `deleted_at?`, `purge_after?` | 불변 파일 ID와 저장 키. `UNIQUE(storage_key)`, `CHECK(byte_size > 0)`. 최대 크기는 서버·계정 정책으로 검사. `(server_id,project_id)`, `(sha256)` |
| `attachment_uploads` | `id PK`, `attachment_id?`, `server_id?`, `project_id?`, `owner_user_id`, `reserved_bytes`, `state`, `expires_at`, `created_at`, `committed_at?` | 업로드 전 용량 예약과 고아 객체 정리. `state IN ('reserved','committed','expired','failed')` |
| `user_storage_quotas` | `user_id PK/FK`, `quota_bytes`, `used_bytes`, `reserved_bytes`, `updated_at`, `updated_by?` | 개인 문서·개인 대화 첨부용. 기본 2GB(2,000,000,000바이트), 서비스 운영자가 계정별 조정 |
| `channel_message_attachments` | `server_id`, `message_id`, `attachment_id`, `sort_order` | 복합 PK·FK. 메시지당 개수는 트랜잭션에서 검사 |
| `conversation_message_attachments` | `conversation_id`, `message_id`, `attachment_id`, `sort_order` | 개인 대화 첨부. 대화 참여 RLS를 따름 |
| `note_revision_attachments` | `server_id?`, `note_id`, `revision_id`, `attachment_id` | 특정 문서 버전에 첨부 고정 |
| `task_attachments` | `server_id`, `task_id`, `attachment_id` | 작업 첨부 |

서버 총사용량은 `servers.storage_used_bytes`, 프로젝트 사용량은 `projects.storage_used_bytes`에 두고, 진행 중 업로드는 각각 `storage_reserved_bytes`에 둔다. 개인 자료는 `user_storage_quotas`의 사용량·예약량으로 관리한다. 업로드 예약은 항상 `servers → projects` 순서로 행을 잠가 교착을 피하고 `used + reserved + new_size <= quota`를 검사한다. 개인 업로드는 해당 사용자 quota 행만 잠그며 서버·프로젝트 행과 함께 잠그지 않는다. 프로젝트가 없는 서버 공용 채널 업로드는 서버 한도만 검사한다. 참조가 여러 개여도 최초 저장 범위에서 한 번만 차감한다. 한도를 현재 사용량보다 낮추면 기존 자료는 유지하고 새 업로드만 막는다. 삭제·purge 시 참조가 0이고 보존 기간이 지난 객체만 저장소에서 제거한 뒤 사용량을 차감한다.

### 3.7 작업·결정·공유

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `tasks` | `server_id`, `id`, `project_id`, `title`, `description_md?`, `assignee_id?`, `due_at?`, `state`, `created_by`, `version`, `created_at`, `updated_at`, `deleted_at?` | `UNIQUE(server_id,id)`. `(server_id,assignee_id,state)`, `(server_id,project_id,state)` |
| `task_sources` | `server_id`, `task_id`, `source_type`, `source_id`, `source_revision_id?`, `created_at` | PK `(server_id,task_id,source_type,source_id)`. 원문 삭제 시 행을 지우지 않고 상태만 파생 표시 |
| `decisions` | `server_id`, `id`, `project_id`, `thread_id?`, `summary_md`, `decided_by`, `note_revision_id?`, `supersedes_id?`, `created_at` | 결정 정정은 이전 결정을 참조하는 새 행 |
| `decision_sources` | `server_id`, `decision_id`, `source_type`, `source_id`, `created_at` | 근거 메시지·문서 버전 연결 |
| `item_grants` | `id PK`, `server_id?`, `note_id?`, `task_id?`, `channel_id?`, `thread_id?`, `attachment_id?`, `grantor_id`, `grantee_id`, `access_level`, `state`, `expires_at?`, `revoked_at?`, `suspended_at?`, `suspension_reason?`, `created_at` | `access_level IN ('read','comment','edit')`, `state IN ('active','suspended','revoked','expired')`, 재공유 권한 없음. 활성 `(grantee_id,expires_at) WHERE state='active'`, `(grantor_id)` |

`item_grants`는 다섯 대상 FK 중 하나만 갖도록 `num_nonnulls(note_id,task_id,channel_id,thread_id,attachment_id)=1`을 검사한다. `server_id IS NULL`이면 `note_id` 또는 `attachment_id`만 허용하고, 서버 자료는 `server_id IS NOT NULL`과 대상 하나를 함께 요구하는 CHECK를 둔다. 서버 자료는 `server_id`와 대상의 복합 FK로 같은 서버를 강제한다. 개인 문서·첨부 공유만 `server_id IS NULL`과 `note_id` 또는 `attachment_id`를 허용하며, 이 경우에도 원본 ID의 전역 FK로 존재를 확인한다. 대상별 부분 UNIQUE 인덱스는 `state='active'`인 행에만 걸고, 재공유 시 만료된 이전 행을 `expired`로 바꾼 뒤 삽입한다.

공유 조회는 `state='active'`, `revoked_at IS NULL`, 만료 시각, 수신자의 명시적 거부, **부여자의 현재 원본 권한**을 같은 트랜잭션에서 확인한다. 제한 프로젝트는 `external_sharing='blocked'`이고 수신자가 프로젝트 밖이면 grant 생성 자체를 거부한다. 이 조건은 `item_grants` 쓰기 트리거에도 둬 직접 SQL 삽입을 막는다. 트리거는 note→vault, task→project, channel→project, thread→channel, attachment→project 경로로 `project_id`를 찾아 정책을 적용한다. RLS는 수신자 본인·서버 경계·만료·활성 상태의 1차 방어를 담당하고, 부여자 권한 변경은 트리거로 grant 상태에 반영하며 보호 근거와 세밀한 동작은 Rust 정책이 검사한다.

### 3.8 알림·검색·멱등성

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `notifications` | `id PK`, `user_id`, `source_event_id`, `read_at?`, `created_at` | `UNIQUE(user_id,source_event_id)`. `(user_id,read_at NULLS FIRST,created_at DESC)` |
| `notification_reasons` | `notification_id`, `reason`, `source_type`, `source_id` | PK `(notification_id,reason,source_type,source_id)`. 멘션·답글·승인 사유를 한 알림에 병합 |
| `search_entries` | `id PK`, `server_id?`, `project_id?`, `conversation_id?`, `conversation_seq?`, `resource_type`, `resource_id`, `title?`, `body_text`, `search_tsv`, `updated_at` | 재생성 가능한 파생 색인. 서버·프로젝트·개인 대화 범위를 CHECK로 하나만 지정하고 각각 RLS 적용 |
| `idempotency_keys` | `actor_id`, `route`, `key`, `request_hash`, `response_status`, `response_json`, `created_at`, `expires_at` | PK `(actor_id,route,key)`. 같은 입력은 기존 응답, 다른 입력은 `409` |

`search_entries`는 원본이 아니다. outbox 소비자가 현재 문서·메시지·작업에서 갱신하며, 검색 결과는 반환 직전에 원본 권한을 다시 검사한다. 권한이 없어진 제목·스니펫·건수는 반환하지 않는다. 한글 부분 검색은 `pg_trgm` GIN, 단어 검색은 `search_tsv` GIN을 비교한다. 색인 지연 시 결과를 추정해 보여주지 않는다.

### 3.9 Outbox·작업 큐·감사

| 테이블 | 핵심 컬럼과 제약 | 목적·인덱스 |
|---|---|---|
| `outbox_events` | `id PK`, `event_seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE`, `server_id?`, `aggregate_type`, `aggregate_id`, `aggregate_seq`, `event_type`, `payload_json`, `created_at`, `published_at?` | `UNIQUE(aggregate_type,aggregate_id,aggregate_seq)`. 미발행 `(created_at) WHERE published_at IS NULL` |
| `processed_events` | `consumer_name`, `event_id`, `processed_at` | PK `(consumer_name,event_id)`. 검색·알림 소비자의 중복 제거 |
| `jobs` | `id PK`, `queue`, `kind`, `payload_json`, `idempotency_key`, `run_at`, `attempts`, `max_attempts`, `lease_until?`, `locked_by?`, `dead_at?`, `last_error?` | `UNIQUE(queue,idempotency_key)`. 대기 후보 `(queue,run_at,lease_until) WHERE dead_at IS NULL` |
| `job_attempts` | `id PK`, `job_id`, `started_at`, `finished_at?`, `result`, `error?` | 실행 이력. 재시도는 새 attempt로 기록 |
| `audit_logs` | `id PK`, `occurred_at`, `actor_id?`, `actor_type`, `on_behalf_of?`, `server_id?`, `action`, `target_type`, `target_id`, `base_revision_id?`, `new_revision_id?`, `policy_version?`, `decision`, `reason?`, `request_id`, `metadata_json` | `(server_id,occurred_at DESC)`, `(actor_id,occurred_at DESC)`. 본문·토큰·비밀값 컬럼 금지 |

작업 큐 소비자는 `FOR UPDATE SKIP LOCKED`로 한 건을 선점하고 `lease_until`을 기록한다. 임대 만료 후 다른 소비자가 재시도하며 `processed_events`와 업무 멱등 키로 중복 적용을 막는다. `jobs`는 후속 에이전트 작업 큐로도 재사용하되 첫 구현에서는 메일·알림·정리·색인 작업에만 쓴다.

## 4. RLS와 권한 경계

### 4.1 기본 설정

```sql
ALTER TABLE app.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.projects FORCE ROW LEVEL SECURITY;

CREATE POLICY projects_server_guard ON app.projects
  USING (app.is_server_member(server_id))
  WITH CHECK (app.is_server_member(server_id));
```

- 모든 요청 트랜잭션은 `SELECT set_config('app.user_id', $1, true)`로 사용자 ID를 설정한다. 세션 전역 `SET`은 쓰지 않는다. 값이 없으면 `app.current_user_id()`가 NULL을 반환하고 정책은 거부한다. 정책에서는 `(SELECT app.current_user_id())` 형태로 호출해 행마다 함수를 다시 평가하지 않게 한다.
- `app.is_server_member(uuid)`, `app.can_access_project(uuid,uuid)`, `app.is_conversation_member(uuid)`, `app.can_read_conversation_message(uuid,bigint)`, `app.has_active_grant(...)`, `app.has_support_target(...)`는 `STABLE SECURITY DEFINER` 함수다. `can_access_project`는 제한 프로젝트의 명시적 허용·거부와 관리 권한을 검사해 공유 차단 트리거가 프로젝트 밖 수신자를 판정하게 한다. `has_active_grant`는 `grantee_id=current_user`, `state='active'`, `revoked_at IS NULL`, `expires_at IS NULL OR expires_at > now()`를 모두 확인한다. 로그인할 수 없는 전용 비슈퍼유저 `synalogue_security`가 소유한다. 이 역할은 헬퍼 함수에만 쓰이며 `BYPASSRLS` 외 불필요한 권한을 갖지 않는다. 함수는 `search_path=pg_catalog,app`을 고정하고 `row_security=off`로 필요한 최소 행만 검사한다. `PUBLIC` 실행 권한은 회수하고 앱·워커 역할에만 필요한 함수 실행을 허용한다.
- 함수는 불리언이나 필요한 ID만 반환한다. 임의 SQL·동적 테이블명·사용자 입력을 실행하지 않는다. 함수 소유 역할은 로그인할 수 없고 앱 역할은 `NOBYPASSRLS`다.
- 트랜잭션 풀링을 써도 `SET LOCAL`만 사용하므로 이전 요청의 사용자·서버 설정이 남지 않는다. 풀에서 꺼낸 연결의 설정 누수 시험을 필수로 한다.

### 4.2 정책 범위

| 자료 | RLS 2차 방어 | Rust 1차 정책 |
|---|---|---|
| 서버 | 활성 서버 멤버만 | 서버 역할·명시적 거부·기능 플래그 |
| 프로젝트 | 활성 서버 멤버이고 `server_all`이거나 `can_access_project`를 통과한 행만 | 제한 프로젝트의 역할·회원별 허용·거부·관리 권한 |
| 채널·작업·서버 문서 | 활성 서버 멤버와 프로젝트 접근을 확인. 공유 대상은 `state='active'`인 grant 수신자만 추가 허용 | 채널별 접근·공개 범위·부여자 현재 권한·보호 근거. 하위 자료는 `project_id`를 직접 두거나 보안 정의 함수로 상위 프로젝트를 확인 |
| 개인 문서·첨부·초안·워크스페이스 분류 | 소유자만. 개인 문서·첨부 공유는 활성 grant 수신자만 추가 허용 | 친구 관계·공유 범위·재공유 금지·원본 정책 |
| 개인 저장 quota | 소유자는 조회, 서비스 운영자는 계정별 조정 | 2GB 기본값과 사용량·예약량 검사, 운영자 변경 감사 |
| 친구·차단·프로필 | 공개 프로필은 인증 사용자, 비공개 설정·차단은 당사자만 | 요청 수신 범위·공통 서버·차단·상태 공개 범위 |
| 개인 대화·메시지 | 최신 epoch의 활성 참여자이고 `seq >= join_seq`인 행만. 단 메시지 요청 수신자는 `pending` 요청에 연결된 텍스트 한 건만 SELECT 가능 | 초대 수락·메시지 요청·audience_version·차단·인용·첨부. 요청 예외는 SELECT 전용이며 첨부·미리보기·읽음에는 적용하지 않음 |
| 알림·읽음 | 수신자 본인만 | 원본 권한과 알림 사유 병합 |
| 검색 | 서버는 활성 멤버와 `can_access_project`, 대화는 `can_read_conversation_message(conversation_id,conversation_seq)`, 공유는 활성 grant 수신자만 | 원본 권한과 제한 프로젝트·스니펫 재검사 |
| 감사·지원 열람 | 서버 관리자 또는 유효한 지원 grant의 운영자, 당사자 범위만 | 지정 자료·만료·철회·자가 연장 금지·감사 |
| outbox·jobs·processed_events | 앱은 필요한 insert만, 조회·선점은 워커 역할만 | 업무 트랜잭션과 권한 재검사 |

RLS에 모든 역할·프로젝트·공유 조인을 넣지 않는다. RLS는 **서버 경계·소유자·참여 기간·활성 공유 상태**를 막고, Rust가 세밀한 권한을 판정한다. 클라이언트는 DB에 직접 접속할 수 없으므로 RLS를 우회한 임의 쿼리 경로를 노출하지 않는다.

읽기와 쓰기 정책을 분리한다. `SELECT`는 위 표의 조회 조건을 쓰고, `INSERT`·`UPDATE`·`DELETE`는 별도 `WITH CHECK`·정책으로 편집 권한과 소유자를 다시 검사한다. 지원 열람 grant는 SELECT만 허용하고 어떤 쓰기 정책에도 포함하지 않는다. 공유 `read`·`comment` grant는 원문 수정을 허용하지 않으며 `edit` grant만 편집 임대 획득과 변경안 제출을 허용한다.

### 4.3 부여자 권한 상실과 공유 상태 동기화

부여자의 현재 권한을 RLS가 매번 복잡하게 다시 계산하게 하지 않는다. 대신 권한 변경 트랜잭션과 DB 트리거가 영향을 받는 grant를 즉시 `suspended`로 바꾼다. RLS는 활성 상태만 허용하므로 직접 SQL로 권한을 바꿔도 공유가 되살아나지 않는다.

- `users.state`가 `suspended`·`deleted`로 바뀌면 `grantor_id` 또는 `grantee_id`가 그 사용자인 모든 grant를 중지한다. 서버 자료와 `server_id IS NULL`인 개인 문서·첨부 공유를 모두 포함한다.
- `server_members`가 활성에서 탈퇴·추방으로 바뀌면 그 서버에서 부여했거나 그 사용자에게 부여된 grant를 중지한다. 서버에 다시 가입해도 이전 grant를 자동 재개하지 않는다.
- 역할 제거·역할 권한 삭제·명시적 `deny` 추가·`allow` 제거는 영향을 받는 멤버가 부여했거나 그 멤버에게 부여된 grant를 중지한다. 역할 추가·권한 허용 추가만으로는 기존 grant를 중지하지 않는다. 역할 변경은 `server_member_roles`로 현재 멤버를 찾아 적용한다.
- `project_members`·`channel_members`의 제거·거부와 `project_role_access`의 권한 축소는 해당 범위의 grant를 중지한다. 역할 변경은 해당 역할의 모든 멤버에 적용한다.
- 프로젝트 `visibility`가 `server_all → restricted`로 바뀌면 같은 트랜잭션에서 `external_sharing='blocked'`로 전환하고 프로젝트 밖 수신자의 grant를 중지한다. 제한 프로젝트의 `external_sharing`이 `allowed → blocked`로 바뀌어도 같다. 문서·채널을 제한 프로젝트로 이동하거나 보호 정책을 추가할 때도 영향 grant를 중지한다.
- 트리거는 `suspension_reason`과 outbox 이벤트를 남겨 열린 구독을 닫는다. 권한이 복구돼도 이전 grant를 자동 재개하지 않고 새 공유를 만들어야 한다.
- 만료는 조회 시 `expires_at`으로 즉시 거부하고 정리 작업이 `expired`로 표시한다. 회수·중지·만료는 모두 새 조회와 동기화를 막으며 이미 내려받은 독립 사본은 건드리지 않는다.

## 5. 핵심 트랜잭션

### 5.1 초대 가입

1. `signup_invites`를 `FOR UPDATE`로 잠근다.
2. 만료·회수·`used_count < max_uses`를 확인한다.
3. `users`·프로필·redemption을 삽입하고 `used_count`를 증가시킨다.
4. 기본 개인 워크스페이스·개인 저장 quota(2GB)·감사 기록을 같은 트랜잭션에 만든다. 마지막 한 자리 경합은 한 건만 성공한다.

### 5.2 프로젝트 생성

1. `visibility`가 `server_all` 또는 `restricted`로 명시됐는지, 프로젝트 quota가 양수인지 확인한다.
2. 생성 멱등 키를 확인하고 `external_sharing`을 서버 전체 공개는 `allowed`, 제한은 `blocked`로 정한다.
3. 프로젝트·기본 채널·제한 멤버·`default_channel_id`·outbox·감사를 한 트랜잭션에 기록한다.
4. 중복 클릭은 같은 프로젝트와 기본방을 반환한다.

### 5.3 채널·개인 메시지 전송

1. 채널은 `channels`, 개인 대화는 `conversations` 행을 `FOR UPDATE`로 잠가 `last_seq + 1`을 발급한다.
2. 개인 대화는 요청의 `audience_version`이 현재 값과 같은지 확인한다. 다르면 `409`와 현재 참여자 변경 요약을 반환하고 메시지를 저장하지 않는다.
3. 메시지·revision·읽음·outbox·알림을 한 트랜잭션에 기록한다. 채널 스레드 답글은 채널 행 → 스레드 행 순서로 잠가 교착을 피한다.
4. WebSocket은 커밋된 outbox만 전달한다. 재전송은 멱등 키로 같은 메시지 한 건을 반환한다.

### 5.4 문서 저장과 편집 임대

1. `notes`를 `FOR UPDATE`로 잠그고 활성 임대의 보유자·세션·탭·`fencing`·만료·유휴 기한을 확인한다.
2. 새 임대 획득 시 만료된 활성 임대에 `released_at=now(), release_reason='expired'`를 기록해 반환하고 `notes.lock_version`을 증가시켜 새 `fencing`을 발급한다. 이전 탭은 다시 저장할 수 없다.
3. `If-Match`의 revision ID와 SHA-256을 현재 revision과 비교한다. 누락 `428`, 불일치 `412`, 임대 없음·만료·교체 `409`다.
4. 새 `note_revisions` 삽입 → `notes.current_revision_id` 갱신 → outbox·감사 기록을 한 트랜잭션에 처리한다. 검토 대상은 정본 대신 `note_change_proposals`에 저장한다.
5. 연결 단절 60초·무입력 10분은 임대 만료 조건이다. 브라우저 갱신 주기와 백그라운드 탭 동작은 실제 브라우저에서 검증한다.

### 5.5 항목 공유와 회수

1. 원본 행을 잠그고 부여자의 현재 권한·보호 정책·재공유 금지를 확인한다. 제한 프로젝트는 `external_sharing='allowed'`인지 확인하고, `blocked`면 프로젝트 밖 수신자에 대한 grant를 거부한다.
2. `item_grants`에 대상별 FK와 수신자·접근 수준·만료·부여자를 기록한다. 기본은 읽기, 기간 미지정은 무기한이다.
3. 조회·다운로드·검색·구독 때마다 grant와 부여자의 현재 권한을 다시 확인한다. 회수·만료·권한 상실 시 새 조회와 구독을 차단한다.
4. 원본 삭제·서버 폐쇄·부여자 탈퇴는 같은 트랜잭션에서 관련 grant를 회수하고 outbox로 열린 구독을 종료한다.

### 5.6 첨부 업로드와 정리

1. `attachment_uploads`에 예약량을 기록한다. 서버 자료는 `servers → projects` 순서, 개인 자료는 `user_storage_quotas` 행을 잠가 `used + reserved + new_size <= quota`를 검사하고 `storage_reserved_bytes` 또는 개인 `reserved_bytes`를 증가시킨다.
2. 임시 객체에 업로드한 뒤 해시·크기·형식을 검증한다. 확정은 `actual_bytes <= reserved_bytes`를 확인하고 초과하면 거부한다. 같은 잠금 순서로 예약을 `committed`로 바꾸고 예약량 전액을 차감한 뒤 사용량에는 `actual_bytes`만 더한다. 첨부·참조·outbox도 한 트랜잭션에 기록해 이중 합산을 막는다.
3. 실패·만료 업로드는 `expired`·`failed`로 바꾸고 예약량을 차감하며 임시 객체를 삭제한다. 참조가 남은 첨부는 휴지통 기간이 지나도 삭제하지 않는다.

## 6. 인덱스·검색·확장

- 모든 FK에 인덱스를 만든다. 주요 조회 인덱스는 `(server_id,state)`, `(user_id,server_id) WHERE active`, `(channel_id,seq DESC)`, `(conversation_id,seq DESC)`, `(note_id,revision_no DESC)`, `(grantee_id) WHERE state='active'`, `(server_id,occurred_at DESC)`다.
- `note_revisions.body_md`, `channel_messages.body_md`, `conversation_messages.body_md`, `search_entries.body_text`의 `pg_trgm` GIN과 `search_tsv` GIN을 비교한다. 한글 부분 검색은 trigram을 우선 시험하고 짧은 검색어·형태소·오탐을 측정한다.
- `created_at` 범위 조회가 큰 테이블은 BRIN을 후보로 비교한다. 무조건 인덱스를 늘리지 않고 `EXPLAIN (ANALYZE, BUFFERS)`와 쓰기 비용을 함께 본다.
- 초기에는 파티션을 만들지 않는다. 수천만 행, vacuum 지연, 월 단위 삭제 필요가 확인되면 `channel_messages`·`conversation_messages`·`audit_logs`·`outbox_events`를 `created_at` 월별 Range 파티션으로 전환한다. 파티션 키를 PK·UNIQUE에 포함하고 FK 제약을 재검토한다.
- 검색 p95가 목표를 넘으면 읽기 복제본이나 전용 검색으로 분리한다. outbox·jobs 소비자는 같은 바이너리의 별도 프로세스로 먼저 분리하고, 첨부는 `BlobStore` 인터페이스로 로컬에서 S3 호환 저장소로 옮긴다.

## 7. 삭제·보존·백업

| 대상 | 보존과 정리 |
|---|---|
| 문서·메시지·채널·프로젝트 | `deleted_at` 후 30일 휴지통. 복원 시 경로 충돌은 덮어쓰지 않고 사본 이름을 제안 |
| 서버 폐쇄 | 30일 읽기 전용·복구 기간 후 영구 삭제. 초대·쓰기·후속 작업은 즉시 중지 |
| 개인 초안 | 마지막 수정 후 30일. 충돌 복구본은 자동 만료 대상에서 제외하고 해결·삭제 시 정리 |
| 감사 | 1년. 본문·토큰·비밀값을 넣지 않고 배치 삭제 또는 후속 월별 파티션 DROP |
| 첨부 | 참조가 0이고 휴지통·실패 업로드 보존 기간이 지난 뒤 객체 삭제 |
| 계정 삭제 | 30일 유예 후 개인 문서·프로필·로그인 정보 삭제. `users`는 tombstone으로 남겨 팀 기록 FK 유지. 개인 대화의 내 메시지·첨부만 제거하고 상대 메시지는 유지 |
| 백업 | 일 1회 DB와 첨부 매니페스트를 같은 시점으로 묶어 암호화·원격 보관. 7일치만 유지 |

백업 카탈로그는 백업 대상 DB에만 두지 않고 별도 운영 기록에도 남긴다. `backup_runs`에는 시작·종료·DB 스냅숏 식별자·첨부 매니페스트 해시·크기·상태를 기록하고, 월 1회 분리 환경 복구 결과를 `restore_checks`에 남긴다. 복구 시 `PRAGMA`가 아닌 PostgreSQL `pg_amcheck` 또는 동등한 무결성 검사, `note_revisions.sha256`, 첨부 해시, 참조 수, outbox 중복 적용을 대조한다.

연속 WAL 보관은 첫 구현에 넣지 않는다. 따라서 장애 시 최대 약 24시간의 데이터 유실을 허용한다. 복구 시간 목표는 실제 복구 훈련 후 정한다.

## 8. 마이그레이션과 롤백

- 스키마 변경은 버전이 있는 마이그레이션으로 관리하고 `synalogue_migrator`만 실행한다. 앱 시작 시 자동 파괴적 마이그레이션을 하지 않는다.
- 컬럼 추가 → 이중 쓰기·백필 → 읽기 전환 → 이전 컬럼 제거의 expand/contract 순서를 쓴다. 대량 백필은 배치와 체크포인트를 두고 잠금 시간을 제한한다.
- RLS 정책·함수·권한도 마이그레이션에 포함한다. 새 테이블은 RLS 활성화와 정책이 없으면 배포 검사에서 실패시킨다.
- 운영 배포 전 개발 환경에서 같은 마이그레이션을 빈 DB와 복제한 가상 데이터에 적용한다. 실패 시 코드 롤백과 함께 이전 스키마 호환성을 확인하며, DB를 자동으로 과거 백업으로 되돌리지 않는다.

## 9. 필수 검증

| 분류 | 시험과 합격 기준 |
|---|---|
| RLS | 앱 역할로 다른 서버 ID 삽입·조회·수정, 사용자 설정 누락, 풀 재사용, 친구·공유·지원 만료, 개인 대화 재입장. 교차 서버·이전 참여 기록 노출 0건 |
| 동시성 | 초대 마지막 자리, 프로젝트 중복 생성, 메시지 동시 전송, 읽음 역순 요청, 편집 임대 경합, 이전 fencing 저장, 승인 중복 클릭. 순번 중복·덮어쓰기·중복 적용 0건 |
| 권한 | 제한 프로젝트 이름·검색 건수·알림·자동완성, 항목 공유 부여자 권한 상실, 명시적 거부, 재공유 시도. 모든 경로에서 차단 |
| 문서 | UTF-8 무편집 왕복 바이트·해시 일치, 한글 조합, ETag 누락 `428`·불일치 `412`, 임대 만료 `409`, 충돌본 양쪽 보존 |
| 첨부 | 서버·프로젝트 동시 업로드 경합, 참조 중복, 실패 업로드, HTML·SVG 다운로드, 디스크 부족. 한도 초과·참조 없는 객체 조기 삭제 0건 |
| 복구 | 일일 백업 7일치 중 최신본과 이전본을 분리 복구. DB 무결성·첨부 해시·버전·권한·outbox 중복 대조 |
| 확장 | 노트 1만·메시지 10만과 5만·50만에서 p50·p95·p99, 오류율, DB 잠금, 디스크 증가를 측정. 측정 전 성능 보장 표현 금지 |

관련 문서: [웹 상세 설계](web-detail.md) · [UI 설계](ui-design.md) · [기능표](features.md) · [Rust 구성](rust-stack.md)
