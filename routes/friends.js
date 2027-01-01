const express = require("express");
const pool = require("../config/database");
const auth = require("../middleware/auth");
const { sendPushNotification } = require("../services/push");

const router = express.Router();
router.use(auth);

function notifyUser(io, userId, event, data) {
    if (io) io.to("user:" + userId).emit(event, data);
}

// Search users by username
router.get("/search", async (req, res) => {
    try {
        const q = String(req.query.q || "").trim();

        if (q.length < 2) {
            return res.json({ success: true, users: [] });
        }

        const result = await pool.query(`
            SELECT u.id, u.username, u.full_name, u.avatar_url
            FROM users u
            WHERE u.is_active = TRUE
              AND u.id <> $1
              AND (u.username ILIKE $2 OR COALESCE(u.full_name, '') ILIKE $2)
              AND NOT EXISTS (
                  SELECT 1 FROM friendships f
                  WHERE (f.user_a = LEAST($1::uuid, u.id)
                     AND f.user_b = GREATEST($1::uuid, u.id))
              )
              AND NOT EXISTS (
                  SELECT 1 FROM friend_requests fr
                  WHERE fr.status = 'pending'
                    AND (
                        (fr.requester_id = $1 AND fr.recipient_id = u.id)
                        OR (fr.requester_id = u.id AND fr.recipient_id = $1)
                    )
              )
              AND NOT EXISTS (
                  SELECT 1 FROM user_blocks b
                  WHERE (b.blocker_id = $1 AND b.blocked_id = u.id)
                     OR (b.blocker_id = u.id AND b.blocked_id = $1)
              )
            ORDER BY u.username
            LIMIT 20
        `, [req.user.id, "%" + q + "%"]);

        res.json({ success: true, users: result.rows });
    } catch (error) {
        console.error("Friend search error:", error);
        res.status(500).json({ success: false, message: "Kullanici aramasi basarisiz." });
    }
});

// Send friend request
router.post("/requests", async (req, res) => {
    try {
        const recipientId = String(req.body.user_id || "");

        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(recipientId)) {
            return res.status(400).json({ success: false, message: "Gecersiz kullanici." });
        }

        if (recipientId === req.user.id) {
            return res.status(400).json({ success: false, message: "Kendinize istek gonderemezsiniz." });
        }

        const client = await pool.connect();

        try {
            await client.query("BEGIN");

            const target = await client.query(
                "SELECT id FROM users WHERE id = $1 AND is_active = TRUE",
                [recipientId]
            );

            if (!target.rowCount) {
                await client.query("ROLLBACK");
                return res.status(404).json({ success: false, message: "Kullanici bulunamadi." });
            }

            const blocked = await client.query(`
                SELECT 1 FROM user_blocks
                WHERE (blocker_id = $1 AND blocked_id = $2)
                   OR (blocker_id = $2 AND blocked_id = $1)
            `, [req.user.id, recipientId]);

            if (blocked.rowCount) {
                await client.query("ROLLBACK");
                return res.status(403).json({ success: false, message: "Bu kullaniciya istek gonderilemiyor." });
            }

            const a = await client.query(`
                SELECT 1 FROM friendships
                WHERE user_a = LEAST($1::uuid, $2::uuid)
                  AND user_b = GREATEST($1::uuid, $2::uuid)
            `, [req.user.id, recipientId]);

            if (a.rowCount) {
                await client.query("ROLLBACK");
                return res.status(409).json({ success: false, message: "Bu kullanici zaten kisilerinizde." });
            }

            const existing = await client.query(`
                SELECT id, requester_id, recipient_id
                FROM friend_requests
                WHERE status = 'pending'
                  AND (
                      (requester_id = $1 AND recipient_id = $2)
                      OR (requester_id = $2 AND recipient_id = $1)
                  )
                LIMIT 1
            `, [req.user.id, recipientId]);

            if (existing.rowCount) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                    success: false,
                    message: "Bu iki kullanici arasinda bekleyen bir istek zaten var.",
                    request: existing.rows[0]
                });
            }

            const inserted = await client.query(`
                INSERT INTO friend_requests (requester_id, recipient_id)
                VALUES ($1, $2)
                RETURNING id, requester_id, recipient_id, status, created_at
            `, [req.user.id, recipientId]);

            await client.query("COMMIT");

            notifyUser(req.app.get("io"), recipientId, "friend_request_received", {
                request: inserted.rows[0]
            });

            sendPushNotification(recipientId, {
                title: "Yeni arkadaşlık isteği",
                body: (req.user.full_name || req.user.username) + " size arkadaşlık isteği gönderdi.",
                tag: "friend-request-" + inserted.rows[0].id,
                url: "/chat.html",
                type: "friend_request"
            }).catch(error => {
                console.error("Arkadaşlık push bildirimi hatası:", error);
            });

            res.status(201).json({ success: true, request: inserted.rows[0] });
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    } catch (error) {
        console.error("Friend request error:", error);
        res.status(500).json({ success: false, message: "Arkadaslik istegi gonderilemedi." });
    }
});

// Incoming requests
router.get("/requests/incoming", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT fr.id, fr.created_at, fr.status,
                   u.id AS user_id, u.username, u.full_name, u.avatar_url
            FROM friend_requests fr
            JOIN users u ON u.id = fr.requester_id
            WHERE fr.recipient_id = $1 AND fr.status = 'pending'
            ORDER BY fr.created_at DESC
        `, [req.user.id]);

        res.json({ success: true, requests: result.rows });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Gelen istekler alinamadi." });
    }
});

// Outgoing requests
router.get("/requests/outgoing", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT fr.id, fr.created_at, fr.status,
                   u.id AS user_id, u.username, u.full_name, u.avatar_url
            FROM friend_requests fr
            JOIN users u ON u.id = fr.recipient_id
            WHERE fr.requester_id = $1 AND fr.status = 'pending'
            ORDER BY fr.created_at DESC
        `, [req.user.id]);

        res.json({ success: true, requests: result.rows });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Gonderilen istekler alinamadi." });
    }
});

// Accept request
router.post("/requests/:id/accept", async (req, res) => {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const request = await client.query(`
            SELECT * FROM friend_requests
            WHERE id = $1 AND recipient_id = $2 AND status = 'pending'
            FOR UPDATE
        `, [req.params.id, req.user.id]);

        if (!request.rowCount) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Bekleyen istek bulunamadi." });
        }

        const item = request.rows[0];

        const blocked = await client.query(`
            SELECT 1 FROM user_blocks
            WHERE (blocker_id = $1 AND blocked_id = $2)
               OR (blocker_id = $2 AND blocked_id = $1)
        `, [req.user.id, item.requester_id]);

        if (blocked.rowCount) {
            await client.query("ROLLBACK");
            return res.status(403).json({ success: false, message: "Engellenmis kullanici ile arkadas olunamaz." });
        }

        await client.query(`
            UPDATE friend_requests
            SET status = 'accepted', responded_at = NOW()
            WHERE id = $1
        `, [item.id]);

        await client.query(`
            INSERT INTO friendships (user_a, user_b)
            VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid))
            ON CONFLICT (user_a, user_b) DO NOTHING
        `, [req.user.id, item.requester_id]);

        await client.query("COMMIT");

        const io = req.app.get("io");
        notifyUser(io, item.requester_id, "friend_request_updated", { request_id: item.id, status: "accepted" });
        notifyUser(io, req.user.id, "friend_request_updated", { request_id: item.id, status: "accepted" });

        res.json({ success: true, message: "Arkadaslik istegi kabul edildi." });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error(error);
        res.status(500).json({ success: false, message: "Istek kabul edilemedi." });
    } finally {
        client.release();
    }
});

// Reject request
router.post("/requests/:id/reject", async (req, res) => {
    try {
        const result = await pool.query(`
            UPDATE friend_requests
            SET status = 'rejected', responded_at = NOW()
            WHERE id = $1 AND recipient_id = $2 AND status = 'pending'
            RETURNING id, requester_id
        `, [req.params.id, req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({ success: false, message: "Bekleyen istek bulunamadi." });
        }

        notifyUser(req.app.get("io"), result.rows[0].requester_id, "friend_request_updated", {
            request_id: result.rows[0].id,
            status: "rejected"
        });

        res.json({ success: true, message: "Istek reddedildi." });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Istek reddedilemedi." });
    }
});

// Cancel own outgoing request
router.delete("/requests/:id", async (req, res) => {
    try {
        const result = await pool.query(`
            UPDATE friend_requests
            SET status = 'cancelled', responded_at = NOW()
            WHERE id = $1 AND requester_id = $2 AND status = 'pending'
            RETURNING id, recipient_id
        `, [req.params.id, req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({ success: false, message: "Bekleyen gonderilmis istek bulunamadi." });
        }

        notifyUser(req.app.get("io"), result.rows[0].recipient_id, "friend_request_updated", {
            request_id: result.rows[0].id,
            status: "cancelled"
        });

        res.json({ success: true });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Istek iptal edilemedi." });
    }
});

// List friends
router.get("/", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT u.id, u.username, u.full_name, u.avatar_url, u.last_seen_at
            FROM (
                SELECT CASE
                    WHEN f.user_a = $1 THEN f.user_b
                    ELSE f.user_a
                END AS friend_id
                FROM friendships f
                WHERE f.user_a = $1 OR f.user_b = $1

                UNION

                SELECT CASE
                    WHEN fr.requester_id = $1 THEN fr.recipient_id
                    ELSE fr.requester_id
                END AS friend_id
                FROM friend_requests fr
                WHERE fr.status = 'accepted'
                  AND (fr.requester_id = $1 OR fr.recipient_id = $1)
            ) friends
            JOIN users u ON u.id = friends.friend_id
            WHERE NOT EXISTS (
                SELECT 1 FROM user_blocks b
                WHERE (b.blocker_id = $1 AND b.blocked_id = u.id)
                   OR (b.blocker_id = u.id AND b.blocked_id = $1)
            )
            ORDER BY u.full_name
        `, [req.user.id]);

        console.info("PIACHAT_USER_FRIENDS", JSON.stringify({ role: req.user.role, total: result.rowCount }));
        res.json({ success: true, friends: result.rows });
    } catch (error) {
        console.error("Friends list error:", error);
        res.status(500).json({ success: false, message: "Kisiler listesi alinamadi." });
    }
});

// Remove friend
router.delete("/:userId", async (req, res) => {
    try {
        const result = await pool.query(`
            DELETE FROM friendships
            WHERE user_a = LEAST($1::uuid, $2::uuid)
              AND user_b = GREATEST($1::uuid, $2::uuid)
            RETURNING id
        `, [req.user.id, req.params.userId]);

        if (!result.rowCount) {
            return res.status(404).json({ success: false, message: "Arkadaslik bulunamadi." });
        }

        res.json({ success: true });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Arkadas silinemedi." });
    }
});

// List blocked users
router.get("/blocks", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT u.id, u.username, u.full_name, u.avatar_url, b.created_at
            FROM user_blocks b
            JOIN users u ON u.id = b.blocked_id
            WHERE b.blocker_id = $1
            ORDER BY b.created_at DESC
        `, [req.user.id]);

        res.json({ success: true, users: result.rows });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Engellenenler listesi alinamadi." });
    }
});

// Block user
router.post("/blocks/:userId", async (req, res) => {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const target = await client.query(
            "SELECT id FROM users WHERE id = $1 AND is_active = TRUE",
            [req.params.userId]
        );

        if (!target.rowCount || req.params.userId === req.user.id) {
            await client.query("ROLLBACK");
            return res.status(400).json({ success: false, message: "Gecersiz kullanici." });
        }

        await client.query(`
            INSERT INTO user_blocks (blocker_id, blocked_id)
            VALUES ($1, $2)
            ON CONFLICT (blocker_id, blocked_id) DO NOTHING
        `, [req.user.id, req.params.userId]);

        await client.query(`
            DELETE FROM friendships
            WHERE user_a = LEAST($1::uuid, $2::uuid)
              AND user_b = GREATEST($1::uuid, $2::uuid)
        `, [req.user.id, req.params.userId]);

        await client.query(`
            UPDATE friend_requests
            SET status = 'cancelled', responded_at = NOW()
            WHERE status = 'pending'
              AND (
                  (requester_id = $1 AND recipient_id = $2)
                  OR (requester_id = $2 AND recipient_id = $1)
              )
        `, [req.user.id, req.params.userId]);

        await client.query("COMMIT");

        res.json({ success: true, message: "Kullanici engellendi." });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error(error);
        res.status(500).json({ success: false, message: "Kullanici engellenemedi." });
    } finally {
        client.release();
    }
});

// Unblock user
router.delete("/blocks/:userId", async (req, res) => {
    try {
        const result = await pool.query(`
            DELETE FROM user_blocks
            WHERE blocker_id = $1 AND blocked_id = $2
            RETURNING id
        `, [req.user.id, req.params.userId]);

        res.json({ success: true, removed: result.rowCount > 0 });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: "Engel kaldirilamadi." });
    }
});

module.exports = router;

