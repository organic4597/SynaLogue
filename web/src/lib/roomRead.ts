import { api } from './api';

export type Room = { conversation_id: string } | { channel_id: string };

/** 한 대화방의 미확인 알림을 모두 읽음으로 바꾸고 배지를 갱신한다. */
export async function markRoomRead(room: Room): Promise<void> {
  try {
    const res = await api<{ updated: number; unread_count: number }>('/notifications/read-all', 'POST', {
      ...room,
      include_muted: true,
    });
    if (res.updated > 0) {
      window.dispatchEvent(
        new CustomEvent('synalogue:notifications-sync', {
          detail: { unreadCount: res.unread_count, sourceId: 'room-read' },
        }),
      );
    }
  } catch {
    // 읽음 처리는 부가 동작이다. 실패하면 다음에 방을 볼 때 다시 시도한다.
  }
}
