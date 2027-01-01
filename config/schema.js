// Idempotent production schema repair. Adds only missing columns/tables.
module.exports = async function ensureDatabaseSchema(pool) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query(`
            ALTER TABLE conversation_members
                ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ
        `);
        await client.query(`
            ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS friendships (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_a UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                user_b UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT friendships_user_pair_unique UNIQUE (user_a, user_b),
                CONSTRAINT friendships_user_order CHECK (user_a < user_b)
            )
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS friend_requests (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                requester_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                status VARCHAR(20) NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                responded_at TIMESTAMPTZ,
                CONSTRAINT friend_requests_distinct_users CHECK (requester_id <> recipient_id)
            )
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS user_blocks (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                blocker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                blocked_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                CONSTRAINT user_blocks_distinct_users CHECK (blocker_id <> blocked_id),
                CONSTRAINT user_blocks_pair_unique UNIQUE (blocker_id, blocked_id)
            )
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_friend_requests_recipient_status
            ON friend_requests (recipient_id, status, created_at DESC)
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_friend_requests_requester_status
            ON friend_requests (requester_id, status, created_at DESC)
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_user_blocks_blocker
            ON user_blocks (blocker_id, created_at DESC)
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS statuses (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                text TEXT,
                media_url TEXT,
                media_type VARCHAR(10) NOT NULL DEFAULT 'text' CHECK (media_type IN ('text','image','video')),
                background VARCHAR(20) NOT NULL DEFAULT '#1f2a44',
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours')
            )
        `);
        await client.query(`
            ALTER TABLE statuses ADD COLUMN IF NOT EXISTS audience_mode VARCHAR(12) NOT NULL DEFAULT 'friends';
        ALTER TABLE statuses ADD COLUMN IF NOT EXISTS audience_user_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
        CREATE TABLE IF NOT EXISTS status_views (
                status_id UUID NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
                viewer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                PRIMARY KEY (status_id, viewer_id)
            )
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS app_settings (
                setting_key VARCHAR(100) PRIMARY KEY,
                setting_value TEXT NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `);
        await client.query("INSERT INTO app_settings(setting_key,setting_value) VALUES('status_display_seconds','60'),('status_lifetime_hours','24') ON CONFLICT(setting_key) DO NOTHING");
        await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS status_blocked_until TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS status_block_reason TEXT, ADD COLUMN IF NOT EXISTS status_block_permanent BOOLEAN NOT NULL DEFAULT FALSE");
        await client.query("CREATE INDEX IF NOT EXISTS idx_statuses_expiry ON statuses (expires_at, user_id)");
        await client.query("CREATE INDEX IF NOT EXISTS idx_status_views_viewer ON status_views (viewer_id, status_id)");
        await client.query("DELETE FROM statuses WHERE expires_at <= NOW()");

        await client.query(`
            CREATE TABLE IF NOT EXISTS access_event_logs (
                id BIGSERIAL PRIMARY KEY,
                event_type VARCHAR(40) NOT NULL,
                user_id UUID REFERENCES users(id) ON DELETE SET NULL,
                username_attempt VARCHAR(150),
                actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
                ip_address TEXT,
                user_agent TEXT,
                device_info JSONB NOT NULL DEFAULT '{}'::jsonb,
                details JSONB NOT NULL DEFAULT '{}'::jsonb,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `);
        await client.query("CREATE INDEX IF NOT EXISTS idx_access_event_logs_created ON access_event_logs (created_at DESC)");
        await client.query("CREATE INDEX IF NOT EXISTS idx_access_event_logs_user ON access_event_logs (user_id, created_at DESC)");
        await client.query("CREATE INDEX IF NOT EXISTS idx_access_event_logs_type ON access_event_logs (event_type, created_at DESC)");

        await client.query(`
            CREATE TABLE IF NOT EXISTS meeting_rooms (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                code VARCHAR(24) NOT NULL UNIQUE,
                title VARCHAR(120) NOT NULL,
                host_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                room_type VARCHAR(16) NOT NULL DEFAULT 'meeting' CHECK (room_type IN ('meeting','webinar')),
                visibility VARCHAR(16) NOT NULL DEFAULT 'link' CHECK (visibility IN ('link','private')),
                max_participants INTEGER NOT NULL DEFAULT 100 CHECK (max_participants BETWEEN 2 AND 1000),
                status VARCHAR(16) NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','live','ended')),
                scheduled_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                started_at TIMESTAMPTZ,
                ended_at TIMESTAMPTZ
            )
        `);
        await client.query("CREATE INDEX IF NOT EXISTS idx_meeting_rooms_host_created ON meeting_rooms(host_id, created_at DESC)");
        await client.query("CREATE INDEX IF NOT EXISTS idx_meeting_rooms_status_created ON meeting_rooms(status, created_at DESC)");
        await client.query("COMMIT");
        const inventory = await client.query(`
            SELECT table_name, column_name, data_type
            FROM information_schema.columns
            WHERE table_schema = 'public'
            ORDER BY table_name, ordinal_position
        `);
        const rowCounts = await client.query(`
            SELECT
                (SELECT COUNT(*) FROM users) AS users,
                (SELECT COUNT(*) FROM conversations) AS conversations,
                (SELECT COUNT(*) FROM conversation_members) AS conversation_members,
                (SELECT COUNT(*) FROM messages) AS messages,
                (SELECT COUNT(*) FROM friend_requests) AS friend_requests,
                (SELECT COUNT(*) FROM friendships) AS friendships,
                (SELECT COUNT(*) FROM user_blocks) AS user_blocks
        `);
        const roles = await client.query("SELECT role, COUNT(*)::int AS total FROM users GROUP BY role ORDER BY role");
        console.log("PIACHAT_SCHEMA_INVENTORY", JSON.stringify(inventory.rows));
        console.log("PIACHAT_DATA_COUNTS", JSON.stringify(rowCounts.rows[0]));
        console.log("PIACHAT_ROLE_COUNTS", JSON.stringify(roles.rows));
        console.log("PiaChat veritabani semasi kontrol edildi ve eksik alanlar hazirlandi.");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
};
