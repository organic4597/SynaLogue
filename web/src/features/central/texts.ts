// Wording for central sign-in, in one place. Plain Korean: what happened, and
// what the reader can do next.

/** Codes the server puts in `#central-error=`. */
const ERRORS: Record<string, string> = {
  expired: "로그인 시도가 만료되었습니다. 다시 시작해 주세요.",
  other_browser:
    "로그인은 시작한 브라우저에서 끝내야 합니다. 이 브라우저에서 다시 시작해 주세요.",
  cancelled:
    "SynaLogue 계정 로그인을 마치지 못했습니다. 다시 시도해 주세요. 계속 안 되면 SynaLogue 계정 상태를 확인하거나 서버 운영자에게 문의해 주세요.",
  failed:
    "SynaLogue 계정 로그인에 실패했습니다. 다시 시도하고, 계속 안 되면 서버 운영자에게 알려 주세요.",
  unreachable:
    "SynaLogue 계정 서비스에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.",
  busy: "지금 로그인 요청이 많습니다. 잠시 후 다시 시도해 주세요.",
  not_available:
    "이 서버는 SynaLogue 계정 로그인을 쓰지 않습니다. 기존 방식으로 로그인해 주세요.",
  closed:
    "이 서버는 정지되어 새로 로그인할 수 없습니다. 서버 운영자에게 문의해 주세요.",
  server_pending:
    "이 서버는 중앙의 승인을 기다리고 있어 지금은 운영자만 들어올 수 있습니다. 승인된 뒤 다시 시도해 주세요.",
  banned: "이 서버의 운영자가 이 계정의 입장을 막았습니다.",
  stale_auth:
    "본인 확인을 새로 해야 합니다. SynaLogue 계정의 비밀번호나 패스키를 다시 입력해 주세요.",
  linked_elsewhere:
    "그 SynaLogue 계정은 이미 이 서버의 다른 사용자에게 연결되어 있습니다. 다른 SynaLogue 계정을 쓰거나 운영자에게 문의해 주세요.",
  wrong_account:
    "지금 로그인한 사용자에게 연결된 SynaLogue 계정이 아닙니다. 연결한 계정으로 다시 확인해 주세요.",
  suspended:
    "이 서버의 운영자가 계정을 정지했습니다. 운영자에게 문의해 주세요.",
  central_disabled:
    "SynaLogue 중앙 계정이 정지되어 들어올 수 없습니다. 중앙 계정의 안내를 확인해 주세요.",
  central_deleting:
    "SynaLogue 중앙 계정의 삭제를 요청한 상태입니다. 중앙 계정에서 삭제를 취소하면 다시 들어올 수 있습니다.",
  central_deleted:
    "SynaLogue 중앙 계정이 삭제되었습니다. 서버 운영자에게 문의해 주세요.",
  central_unverified:
    "중앙 서버에서 계정을 7일 넘게 확인하지 못했습니다. 잠시 후 다시 시도하고, 계속되면 서버 운영자에게 알려 주세요.",
};

export const centralError = (code: string) => ERRORS[code] ?? ERRORS.failed;

export const OPERATOR_CAN_READ =
  "이 서버의 운영자는 이 서버에 있는 문서와 대화를 볼 수 있습니다.";

export const SERVER_STATES: Record<string, string> = {
  pending: "승인 대기",
  active: "사용 중",
  suspended: "정지",
  rejected: "거절",
  removed: "해제됨",
};

/** Seconds since 1970 as a Korean date and time. */
export const dateTime = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString("ko-KR", {
    dateStyle: "long",
    timeStyle: "short",
  });

export const messageOf = (e: unknown) =>
  e instanceof Error ? e.message : "요청을 처리하지 못했습니다.";

/** Set when the browser comes back from confirming the central account. */
export const REAUTH_DONE = "synalogue:central-reauth";
