export type UserPreferences = {
  theme: "light" | "dark" | "system";
  density: "compact" | "comfortable";
  sidebar_collapsed: boolean;
  default_channels: Record<string, string>;
  notify_mentions: boolean;
  notify_handoffs: boolean;
};

export type Me = {
  id: string;
  email?: string;
  username: string;
  display_name: string;
  bio?: string;
  avatar_color?: string;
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
    throw new Error(
      path === "/login" && response.status === 401
        ? "이메일과 비밀번호를 확인하세요."
        : data?.error ||
            "요청을 처리하지 못했습니다. 입력 내용을 확인해 주세요.",
    );
  return data;
}
