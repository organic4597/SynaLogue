export type UserPreferences = {
  theme: "light" | "dark" | "system";
  density: "compact" | "comfortable";
  sidebar_collapsed: boolean;
  default_channels: Record<string, string>;
  notify_mentions: boolean;
  notify_handoffs: boolean;
  start_page?: "홈" | "문서" | "정리" | "서버" | "대화" | "알림함";
  font_scale?: "small" | "normal" | "large";
  editor_mode?: "live" | "source" | "split";
  editor_font?: "sans" | "serif" | "mono";
  editor_line_width?: "narrow" | "normal" | "wide";
  editor_tab_size?: 2 | 4;
  editor_auto_save_sec?: 3 | 5 | 10 | 30;
  notify_replies?: boolean;
  notify_sound?: boolean;
  dnd_enabled?: boolean;
  timeline_default_weeks?: 2 | 6;
  default_daily_hours?: number;
};

/** Present only on a server that uses central sign-in. */
export type CentralInfo = {
  mode: "local" | "transition" | "central";
  linked: boolean;
  username: string | null;
  id: string | null;
  owner: boolean;
  has_password: boolean;
  server_state: string | null;
  reason: string | null;
  ends_at: number | null;
  unverified_since: number | null;
};

export type Me = {
  id: string;
  central?: CentralInfo;
  email?: string | null;
  username: string;
  display_name: string;
  bio?: string;
  avatar_color?: string;
  avatar_url?: string | null;
  operator: boolean;
  used: number;
  quota: number;
  preferences?: UserPreferences;
};
export async function api<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await fetch("/api/v1" + path, {
    method,
    headers: {
      "X-SynaLogue": "1",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (response.status === 401 && path != "/login")
    window.dispatchEvent(new Event("expired"));
  if (!response.ok)
    throw Object.assign(
      new Error(
        path === "/login" && response.status === 401
          ? "이메일과 비밀번호를 확인하세요."
          : data?.error ||
              "요청을 처리하지 못했습니다. 입력 내용을 확인해 주세요.",
      ),
      { status: response.status },
    );
  return data;
}
