CREATE TABLE app.social_blocks (
    blocker_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    blocked_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (blocker_id, blocked_id),
    CHECK (blocker_id <> blocked_id)
);

CREATE INDEX social_blocks_blocked_idx ON app.social_blocks (blocked_id, blocker_id);

CREATE TABLE app.social_friendships (
    user_low uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    user_high uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_low, user_high),
    CHECK (user_low < user_high)
);

CREATE INDEX social_friendships_high_idx ON app.social_friendships (user_high, user_low);

CREATE TABLE app.social_friend_requests (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    sender_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    recipient_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'canceled')),
    created_at timestamptz NOT NULL DEFAULT now(),
    responded_at timestamptz,
    CHECK (sender_id <> recipient_id)
);

CREATE UNIQUE INDEX social_friend_requests_pending_pair_idx
    ON app.social_friend_requests (LEAST(sender_id, recipient_id), GREATEST(sender_id, recipient_id))
    WHERE status = 'pending';
CREATE INDEX social_friend_requests_recipient_idx
    ON app.social_friend_requests (recipient_id, status, created_at DESC);
CREATE INDEX social_friend_requests_sender_idx
    ON app.social_friend_requests (sender_id, status, created_at DESC);

CREATE TABLE app.social_conversations (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    kind text NOT NULL CHECK (kind IN ('direct', 'group')),
    title text NOT NULL DEFAULT '' CHECK (char_length(title) <= 100),
    created_by uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    direct_user_low uuid REFERENCES app.users(id) ON DELETE CASCADE,
    direct_user_high uuid REFERENCES app.users(id) ON DELETE CASCADE,
    audience_version bigint NOT NULL DEFAULT 1 CHECK (audience_version >= 1),
    last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    active_member_ids uuid[] NOT NULL DEFAULT '{}',
    invited_member_ids uuid[] NOT NULL DEFAULT '{}',
    ever_member_ids uuid[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (kind = 'direct' AND direct_user_low IS NOT NULL AND direct_user_high IS NOT NULL AND direct_user_low < direct_user_high)
        OR
        (kind = 'group' AND direct_user_low IS NULL AND direct_user_high IS NULL)
    ),
    UNIQUE (direct_user_low, direct_user_high)
);

CREATE INDEX social_conversations_ever_members_gin_idx
    ON app.social_conversations USING GIN (ever_member_ids);
CREATE INDEX social_conversations_active_members_gin_idx
    ON app.social_conversations USING GIN (active_member_ids);
CREATE INDEX social_conversations_invited_members_gin_idx
    ON app.social_conversations USING GIN (invited_member_ids);
CREATE INDEX social_conversations_updated_idx
    ON app.social_conversations (updated_at DESC);

CREATE TABLE app.social_conversation_members (
    conversation_id uuid NOT NULL REFERENCES app.social_conversations(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'left')),
    invited_by uuid REFERENCES app.users(id) ON DELETE SET NULL,
    join_seq bigint NOT NULL DEFAULT 0 CHECK (join_seq >= 0),
    joined_at timestamptz NOT NULL DEFAULT now(),
    left_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, user_id)
);

CREATE INDEX social_conversation_members_user_idx
    ON app.social_conversation_members (user_id, status, conversation_id);

CREATE TABLE app.social_messages (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    conversation_id uuid NOT NULL REFERENCES app.social_conversations(id) ON DELETE CASCADE,
    seq bigint NOT NULL CHECK (seq >= 1),
    sender_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    client_msg_id text NOT NULL CHECK (char_length(client_msg_id) BETWEEN 1 AND 128),
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (conversation_id, seq),
    UNIQUE (conversation_id, sender_id, client_msg_id)
);

ALTER TABLE app.social_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.social_blocks FORCE ROW LEVEL SECURITY;

CREATE POLICY social_blocks_select ON app.social_blocks
    FOR SELECT
    USING (blocker_id = app.current_user_id() OR blocked_id = app.current_user_id());

CREATE POLICY social_blocks_insert ON app.social_blocks
    FOR INSERT
    WITH CHECK (blocker_id = app.current_user_id());

CREATE POLICY social_blocks_delete ON app.social_blocks
    FOR DELETE
    USING (blocker_id = app.current_user_id());

ALTER TABLE app.social_friendships ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.social_friendships FORCE ROW LEVEL SECURITY;

CREATE POLICY social_friendships_select ON app.social_friendships
    FOR SELECT
    USING (user_low = app.current_user_id() OR user_high = app.current_user_id());

CREATE POLICY social_friendships_insert ON app.social_friendships
    FOR INSERT
    WITH CHECK (user_low = app.current_user_id() OR user_high = app.current_user_id());

CREATE POLICY social_friendships_delete ON app.social_friendships
    FOR DELETE
    USING (user_low = app.current_user_id() OR user_high = app.current_user_id());

ALTER TABLE app.social_friend_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.social_friend_requests FORCE ROW LEVEL SECURITY;

CREATE POLICY social_friend_requests_select ON app.social_friend_requests
    FOR SELECT
    USING (sender_id = app.current_user_id() OR recipient_id = app.current_user_id());

CREATE POLICY social_friend_requests_insert ON app.social_friend_requests
    FOR INSERT
    WITH CHECK (sender_id = app.current_user_id());

CREATE POLICY social_friend_requests_update ON app.social_friend_requests
    FOR UPDATE
    USING (sender_id = app.current_user_id() OR recipient_id = app.current_user_id())
    WITH CHECK (sender_id = app.current_user_id() OR recipient_id = app.current_user_id());

CREATE POLICY social_friend_requests_delete ON app.social_friend_requests
    FOR DELETE
    USING (sender_id = app.current_user_id() OR recipient_id = app.current_user_id());

ALTER TABLE app.social_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.social_conversations FORCE ROW LEVEL SECURITY;

CREATE POLICY social_conversations_select ON app.social_conversations
    FOR SELECT
    USING (
        created_by = app.current_user_id()
        OR app.current_user_id() = ANY(ever_member_ids)
        OR app.current_user_id() = ANY(invited_member_ids)
    );

CREATE POLICY social_conversations_insert ON app.social_conversations
    FOR INSERT
    WITH CHECK (
        created_by = app.current_user_id()
        AND app.current_user_id() = ANY(active_member_ids)
        AND app.current_user_id() = ANY(ever_member_ids)
    );

CREATE POLICY social_conversations_update ON app.social_conversations
    FOR UPDATE
    USING (
        app.current_user_id() = ANY(active_member_ids)
        OR app.current_user_id() = ANY(invited_member_ids)
        OR (kind = 'direct' AND app.current_user_id() = ANY(ever_member_ids))
    )
    WITH CHECK (
        app.current_user_id() = ANY(active_member_ids)
        OR app.current_user_id() = ANY(ever_member_ids)
        OR app.current_user_id() = ANY(invited_member_ids)
    );

ALTER TABLE app.social_conversation_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.social_conversation_members FORCE ROW LEVEL SECURITY;

CREATE POLICY social_conversation_members_select ON app.social_conversation_members
    FOR SELECT
    USING (
        user_id = app.current_user_id()
        OR EXISTS (
            SELECT 1
            FROM app.social_conversations c
            WHERE c.id = app.social_conversation_members.conversation_id
              AND app.current_user_id() = ANY(c.active_member_ids)
        )
    );

CREATE POLICY social_conversation_members_insert ON app.social_conversation_members
    FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM app.social_conversations c
            WHERE c.id = app.social_conversation_members.conversation_id
              AND app.current_user_id() = ANY(c.active_member_ids)
        )
    );

CREATE POLICY social_conversation_members_update ON app.social_conversation_members
    FOR UPDATE
    USING (
        (
            user_id = app.current_user_id()
            AND (
                status IN ('active', 'invited')
                OR EXISTS (
                    SELECT 1
                    FROM app.social_conversations c
                    WHERE c.id = app.social_conversation_members.conversation_id
                      AND c.kind = 'direct'
                )
            )
        )
        OR EXISTS (
            SELECT 1
            FROM app.social_conversations c
            WHERE c.id = app.social_conversation_members.conversation_id
              AND app.current_user_id() = ANY(c.active_member_ids)
        )
    )
    WITH CHECK (
        user_id = app.current_user_id()
        OR EXISTS (
            SELECT 1
            FROM app.social_conversations c
            WHERE c.id = app.social_conversation_members.conversation_id
              AND app.current_user_id() = ANY(c.active_member_ids)
        )
    );

ALTER TABLE app.social_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.social_messages FORCE ROW LEVEL SECURITY;

CREATE POLICY social_messages_select ON app.social_messages
    FOR SELECT
    USING (
        EXISTS (
            SELECT 1
            FROM app.social_conversation_members m
            WHERE m.conversation_id = app.social_messages.conversation_id
              AND m.user_id = app.current_user_id()
              AND m.status = 'active'
              AND app.social_messages.seq > m.join_seq
        )
    );

CREATE POLICY social_messages_insert ON app.social_messages
    FOR INSERT
    WITH CHECK (
        sender_id = app.current_user_id()
        AND EXISTS (
            SELECT 1
            FROM app.social_conversation_members m
            WHERE m.conversation_id = app.social_messages.conversation_id
              AND m.user_id = app.current_user_id()
              AND m.status = 'active'
        )
    );

GRANT SELECT, INSERT, DELETE ON app.social_blocks TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.social_friendships TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.social_friend_requests TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.social_conversations TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.social_conversation_members TO synalogue_app;
GRANT SELECT, INSERT ON app.social_messages TO synalogue_app;
