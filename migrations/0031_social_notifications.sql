-- Expand notification read-state kinds for social DM/group activity.
ALTER TABLE app.notification_item_states
    DROP CONSTRAINT IF EXISTS notification_item_states_kind_check;

ALTER TABLE app.notification_item_states
    ADD CONSTRAINT notification_item_states_kind_check
    CHECK (kind IN (
        'mention',
        'reply',
        'task',
        'friend_request',
        'message',
        'group_invite',
        'friend_accept'
    ));