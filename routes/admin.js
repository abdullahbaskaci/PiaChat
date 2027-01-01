const express = require("express");
const bcrypt = require("bcrypt");
const pool = require("../config/database");
const auth = require("../middleware/auth");
const { supabase, bucketName } = require("../services/storage");

const router = express.Router();

router.use(auth);

router.use((req, res, next) => {
    if (req.user.role !== "admin") {
        return res.status(403).json({
            success: false,
            message: "Bu işlem için yönetici yetkisi gerekiyor."
        });
    }
    next();
});


router.get("/online-users", async (req, res) => {
    try {
        const io = req.app.get("io");
        const onlineUsers = io && io.onlineUsers;

        if (!onlineUsers) {
            return res.json({ success: true, users: [] });
        }

        const userIds = [...onlineUsers.keys()].map(String);

        if (!userIds.length) {
            return res.json({ success: true, users: [] });
        }

        const result = await pool.query(`
            SELECT id, username, full_name, role
            FROM users
            WHERE id::text = ANY($1::text[])
              AND is_active = TRUE
            ORDER BY full_name NULLS LAST, username
        `, [userIds]);

        res.json({
            success: true,
            users: result.rows
        });
    } catch (error) {
        console.error("Çevrimiçi kullanıcılar alınamadı:", error);
        res.status(500).json({
            success: false,
            message: "Çevrimiçi kullanıcılar alınamadı."
        });
    }
});


/* Aktif oturum yönetimi: yönetici dışında erişilemez (router.use(auth + admin) ile korunur). */
router.get("/sessions", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT s.token_hash AS session_key,
                   s.expires_at,
                   u.id AS user_id,
                   u.username,
                   u.full_name,
                   u.role
            FROM user_sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.revoked_at IS NULL
              AND s.expires_at > NOW()
            ORDER BY u.full_name NULLS LAST, u.username, s.expires_at DESC
        `);
        res.json({
            success: true,
            sessions: result.rows.map(row => ({
                session_key: row.session_key,
                user_id: row.user_id,
                username: row.username,
                full_name: row.full_name,
                role: row.role,
                expires_at: row.expires_at
            }))
        });
    } catch (error) {
        console.error("Aktif oturumlar alınamadı:", error);
        res.status(500).json({ success: false, message: "Aktif oturumlar alınamadı." });
    }
});

router.delete("/sessions/:sessionKey", async (req, res) => {
    try {
        const sessionKey = String(req.params.sessionKey || "");
        if (!/^[a-f0-9]{64}$/i.test(sessionKey)) {
            return res.status(400).json({ success: false, message: "Oturum anahtarı geçersiz." });
        }
        const result = await pool.query(`
            UPDATE user_sessions
            SET revoked_at = NOW()
            WHERE token_hash = $1
              AND revoked_at IS NULL
              AND expires_at > NOW()
            RETURNING user_id
        `, [sessionKey]);
        if (!result.rowCount) {
            return res.status(404).json({ success: false, message: "Oturum bulunamadı veya zaten kapatılmış." });
        }
        res.json({ success: true, message: "Oturum kapatıldı." });
    } catch (error) {
        console.error("Oturum kapatılamadı:", error);
        res.status(500).json({ success: false, message: "Oturum kapatılamadı." });
    }
});

router.delete("/users/:id/sessions", async (req, res) => {
    try {
        const result = await pool.query(`
            UPDATE user_sessions
            SET revoked_at = NOW()
            WHERE user_id = $1
              AND revoked_at IS NULL
              AND expires_at > NOW()
            RETURNING token_hash
        `, [req.params.id]);
        res.json({
            success: true,
            revoked: result.rowCount,
            message: result.rowCount
                ? result.rowCount + " oturum kapatıldı."
                : "Bu kullanıcı için açık oturum bulunamadı."
        });
    } catch (error) {
        console.error("Kullanıcı oturumları kapatılamadı:", error);
        res.status(500).json({ success: false, message: "Kullanıcı oturumları kapatılamadı." });
    }
});

router.get("/status-settings", async (req,res) => {
    try {
        const result = await pool.query("SELECT setting_value FROM app_settings WHERE setting_key='status_display_seconds'");
        const life=await pool.query("SELECT setting_value FROM app_settings WHERE setting_key=$1",["status_lifetime_hours"]);
        res.json({success:true,display_seconds:Math.max(5,Math.min(300,Number(result.rows[0]?.setting_value)||60)),lifetime_hours:Math.max(1,Math.min(720,Number(life.rows[0]?.setting_value)||24))});
    } catch(error) {
        console.error("Durum ayarları alınamadı:",error);
        res.status(500).json({success:false,message:"Durum ayarları alınamadı."});
    }
});
router.put("/status-settings", async (req,res) => {
    const seconds=Number(req.body.display_seconds);
    const lifetimeHours=Number(req.body.lifetime_hours);
    if(!Number.isInteger(seconds)||seconds<5||seconds>300||!Number.isInteger(lifetimeHours)||lifetimeHours<1||lifetimeHours>720)
        return res.status(400).json({success:false,message:"Durum süresi 5 ile 300 saniye arasında olmalıdır."});
    try {
        await pool.query(`INSERT INTO app_settings(setting_key,setting_value,updated_at) VALUES('status_display_seconds',$1,NOW()),('status_lifetime_hours',$2,NOW()) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()`,[String(seconds),String(lifetimeHours)]);
        res.json({success:true,display_seconds:seconds,message:"Durum görüntüleme süresi kaydedildi."});
    } catch(error) {
        console.error("Durum ayarı kaydedilemedi:",error);
        res.status(500).json({success:false,message:"Durum ayarı kaydedilemedi."});
    }
});

function validPassword(password) {
    return typeof password === "string" &&
        /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8,}$/.test(password);
}

router.get("/users", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT id, username, full_name, email, phone, role,
                   is_active, created_at, last_seen_at
            FROM users
            ORDER BY created_at DESC
        `);

        res.json({
            success: true,
            users: result.rows
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({
            success: false,
            message: "Kullanıcılar alınamadı."
        });
    }
});

router.get("/users/:id/friends", async (req, res) => {
    try {
        const userId = req.params.id;

        const result = await pool.query(`
            SELECT DISTINCT ON (u.id)
                   u.id, u.username, u.full_name, friends.source
            FROM (
                SELECT CASE
                    WHEN f.user_a::text = $1 THEN f.user_b
                    ELSE f.user_a
                END AS friend_id, 'friendships' AS source
                FROM friendships f
                WHERE f.user_a::text = $1 OR f.user_b::text = $1

                UNION ALL

                SELECT CASE
                    WHEN fr.requester_id::text = $1 THEN fr.recipient_id
                    ELSE fr.requester_id
                END AS friend_id, 'friend_requests' AS source
                FROM friend_requests fr
                WHERE fr.status = 'accepted'
                  AND (fr.requester_id::text = $1 OR fr.recipient_id::text = $1)
            ) friends
            JOIN users u ON u.id = friends.friend_id
            ORDER BY u.id,
                     CASE WHEN friends.source = 'friendships' THEN 0 ELSE 1 END,
                     u.full_name NULLS LAST, u.username
        `, [userId]);

        res.json({ success: true, friends: result.rows });
    } catch (error) {
        console.error("Yönetici arkadaş listesi hatası:", error);
        res.status(500).json({
            success: false,
            message: "Arkadaş listesi alınamadı: " + error.message
        });
    }
});
router.get("/pending-registrations", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT id, username, full_name, phone, created_at
            FROM users
            WHERE approval_status = 'pending'
            ORDER BY created_at ASC
        `);
        res.json({ success: true, users: result.rows });
    } catch (error) {
        console.error("Bekleyen kayıtlar alınamadı:", error);
        res.status(500).json({ success: false, message: "Bekleyen kayıtlar alınamadı." });
    }
});

router.patch("/users/:id/approval", async (req, res) => {
    try {
        const status = String(req.body.status || "");

        if (!["approved", "rejected"].includes(status)) {
            return res.status(400).json({ success: false, message: "Geçersiz onay durumu." });
        }

        const result = await pool.query(`
            UPDATE users
            SET approval_status = $1,
                is_active = $2,
                updated_at = NOW()
            WHERE id = $3
              AND approval_status = 'pending'
            RETURNING id, username, full_name, approval_status, is_active
        `, [status, status === "approved", req.params.id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Bekleyen başvuru bulunamadı."
            });
        }

        if (status === "rejected") {
            await pool.query(`
                UPDATE user_sessions
                SET revoked_at = NOW()
                WHERE user_id = $1 AND revoked_at IS NULL
            `, [req.params.id]);
        }

        res.json({
            success: true,
            message: status === "approved" ? "Üyelik onaylandı." : "Başvuru reddedildi.",
            user: result.rows[0]
        });
    } catch (error) {
        console.error("Üyelik onay işlemi hatası:", error);
        res.status(500).json({ success: false, message: "Onay işlemi tamamlanamadı." });
    }
});
router.post("/users", async (req, res) => {
    try {
        const username = String(req.body.username || "").trim();
        const fullName = String(req.body.full_name || "").trim();
        const password = req.body.password;

        if (!/^[a-zA-Z0-9_.-]{3,50}$/.test(username)) {
            return res.status(400).json({
                success: false,
                message: "Kullanıcı adı 3-50 karakter olmalıdır."
            });
        }

        if (!fullName || fullName.length > 150) {
            return res.status(400).json({
                success: false,
                message: "Ad soyad bilgisi geçersiz."
            });
        }

        if (!validPassword(password)) {
            return res.status(400).json({
                success: false,
                message: "Şifre en az 8 karakter olmalı; büyük harf, küçük harf, rakam ve özel karakter içermelidir."
            });
        }

        const passwordHash = await bcrypt.hash(password, 12);

        const result = await pool.query(`
            INSERT INTO users
                (username, password_hash, full_name, role, is_active)
            VALUES ($1, $2, $3, 'user', TRUE)
            RETURNING id, username, full_name, role, is_active
        `, [username, passwordHash, fullName]);

        res.status(201).json({
            success: true,
            message: "Kullanıcı başarıyla oluşturuldu.",
            user: result.rows[0]
        });

    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Bu kullanıcı adı zaten kullanılıyor."
            });
        }

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Kullanıcı oluşturulamadı."
        });
    }
});


// KULLANICI BILGILERINI DUZENLE
router.patch("/users/:id", async (req, res) => {
    const userId = req.params.id;
    const fullName = String(req.body.full_name || "").trim();
    const email = req.body.email ? String(req.body.email).trim() : null;
    const phone = req.body.phone ? String(req.body.phone).trim() : null;
    const role = req.body.role;
    const isActive = req.body.is_active;

    if (!fullName || fullName.length > 150) {
        return res.status(400).json({ success: false, message: "Ad soyad gecersiz." });
    }

    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: "E-posta adresi gecersiz." });
    }

    if (!["admin", "user"].includes(role) || typeof isActive !== "boolean") {
        return res.status(400).json({ success: false, message: "Yetki veya hesap durumu gecersiz." });
    }

    if (userId === req.user.id &&
        (role !== "admin" || isActive !== true)) {
        return res.status(400).json({
            success: false,
            message: "Kendi yonetici yetkinizi veya hesap durumunuzu degistiremezsiniz."
        });
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const current = await client.query(
            "SELECT id, role, is_active FROM users WHERE id = $1 FOR UPDATE",
            [userId]
        );

        if (!current.rowCount) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Kullanici bulunamadi." });
        }

        const oldUser = current.rows[0];

        if (oldUser.role === "admin" &&
            oldUser.is_active &&
            (role !== "admin" || !isActive)) {
            const admins = await client.query(`
                SELECT COUNT(*)::int AS total
                FROM users
                WHERE role = 'admin' AND is_active = TRUE
            `);

            if (admins.rows[0].total <= 1) {
                await client.query("ROLLBACK");
                return res.status(400).json({
                    success: false,
                    message: "Son aktif yonetici hesabi pasif yapilamaz veya yetkisi dusurulemez."
                });
            }
        }

        const result = await client.query(`
            UPDATE users
            SET full_name = $1,
                email = $2,
                phone = $3,
                role = $4,
                is_active = $5,
                updated_at = NOW()
            WHERE id = $6
            RETURNING id, username, full_name, email, phone, role, is_active
        `, [fullName, email, phone, role, isActive, userId]);

        if (!isActive || oldUser.is_active === false) {
            await client.query(`
                UPDATE user_sessions
                SET revoked_at = NOW()
                WHERE user_id = $1 AND revoked_at IS NULL
            `, [userId]);
        }

        await client.query(`
            INSERT INTO admin_audit_logs
                (admin_id, action, target_type, target_id, details, ip_address)
            VALUES ($1, $2, $3, $4, $5::jsonb, $6)
        `, [
            req.user.id,
            "user_update",
            "user",
            userId,
            JSON.stringify({ full_name: fullName, email, phone, role, is_active: isActive }),
            req.ip
        ]);

        await client.query("COMMIT");

        res.json({
            success: true,
            message: "Kullanici bilgileri guncellendi.",
            user: result.rows[0]
        });
    } catch (error) {
        await client.query("ROLLBACK");

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Bu e-posta adresi baska bir kullanici tarafindan kullaniliyor."
            });
        }

        console.error("Admin kullanici duzenleme:", error);
        res.status(500).json({ success: false, message: "Kullanici guncellenemedi." });
    } finally {
        client.release();
    }
});

// YONETICI TARAFINDAN SIFRE SIFIRLAMA
router.patch("/users/:id/password", async (req, res) => {
    const userId = req.params.id;
    const password = req.body.password;

    if (!validPassword(password)) {
        return res.status(400).json({
            success: false,
            message: "Sifre en az 8 karakter olmali; buyuk harf, kucuk harf, rakam ve ozel karakter icermelidir."
        });
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const user = await client.query(
            "SELECT id FROM users WHERE id = $1 FOR UPDATE",
            [userId]
        );

        if (!user.rowCount) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Kullanici bulunamadi." });
        }

        const passwordHash = await bcrypt.hash(password, 12);

        await client.query(`
            UPDATE users
            SET password_hash = $1,
                updated_at = NOW()
            WHERE id = $2
        `, [passwordHash, userId]);

        await client.query(`
            UPDATE user_sessions
            SET revoked_at = NOW()
            WHERE user_id = $1 AND revoked_at IS NULL
        `, [userId]);

        await client.query(`
            INSERT INTO admin_audit_logs
                (admin_id, action, target_type, target_id, details, ip_address)
            VALUES ($1, $2, $3, $4, $5::jsonb, $6)
        `, [
            req.user.id,
            "user_password_reset",
            "user",
            userId,
            JSON.stringify({ sessions_revoked: true }),
            req.ip
        ]);

        await client.query("COMMIT");

        res.json({
            success: true,
            message: "Sifre yenilendi. Kullanici tum cihazlardan cikis yapti."
        });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("Admin sifre sifirlama:", error);
        res.status(500).json({ success: false, message: "Sifre yenilenemedi." });
    } finally {
        client.release();
    }
});


// ======================================================
// YONETICI SOHBET VE MESAJ DENETIM API'LERI
// Yalnizca admin yetkisiyle erisilebilir.
// Mesaj icerigi goruntuleme islemleri audit log'a yazilir.
// ======================================================

router.get("/audit/conversations", async (req, res) => {
    try {
        const search = String(req.query.search || "").trim().slice(0, 150);
        const userId = String(req.query.userId || "").trim();
        const type = String(req.query.type || "").trim();
        const from = String(req.query.from || "").trim();
        const to = String(req.query.to || "").trim();

        const result = await pool.query(`
            SELECT
                c.id,
                c.title,
                c.type,
                c.created_at,
                c.updated_at,
                COALESCE(last_msg.created_at, c.updated_at, c.created_at) AS last_activity,
                COALESCE(msg_count.total, 0)::int AS message_count,
                last_msg.content AS last_message,
                last_msg.message_type AS last_message_type,
                last_msg.sender_name AS last_sender,
                COALESCE(participants.items, '[]'::json) AS participants
            FROM conversations c
            LEFT JOIN LATERAL (
                SELECT m.created_at, m.content, m.message_type,
                       u.full_name AS sender_name
                FROM messages m
                LEFT JOIN users u ON u.id = m.sender_id
                WHERE m.conversation_id = c.id
                ORDER BY m.created_at DESC
                LIMIT 1
            ) last_msg ON TRUE
            LEFT JOIN LATERAL (
                SELECT COUNT(*) AS total
                FROM messages m
                WHERE m.conversation_id = c.id
            ) msg_count ON TRUE
            LEFT JOIN LATERAL (
                SELECT json_agg(json_build_object(
                    'id', u.id,
                    'username', u.username,
                    'full_name', u.full_name,
                    'avatar_url', u.avatar_url,
                    'role', u.role,
                    'joined_at', cm.joined_at,
                    'left_at', cm.left_at
                ) ORDER BY u.full_name) AS items
                FROM conversation_members cm
                JOIN users u ON u.id = cm.user_id
                WHERE cm.conversation_id = c.id
            ) participants ON TRUE
            WHERE
                ($1 = '' OR
                    COALESCE(c.title, '') ILIKE '%' || $1 || '%' OR
                    COALESCE(last_msg.content, '') ILIKE '%' || $1 || '%' OR
                    EXISTS (
                        SELECT 1
                        FROM conversation_members cm
                        JOIN users u ON u.id = cm.user_id
                        WHERE cm.conversation_id = c.id
                          AND (u.username ILIKE '%' || $1 || '%'
                               OR u.full_name ILIKE '%' || $1 || '%')
                    )
                )
                AND ($2 = '' OR c.type = $2)
                AND ($3 = '' OR EXISTS (
                    SELECT 1 FROM conversation_members cm
                    WHERE cm.conversation_id = c.id
                      AND cm.user_id::text = $3
                ))
                AND ($4 = '' OR COALESCE(last_msg.created_at, c.updated_at, c.created_at) >= $4::date)
                AND ($5 = '' OR COALESCE(last_msg.created_at, c.updated_at, c.created_at) < ($5::date + INTERVAL '1 day'))
            ORDER BY COALESCE(last_msg.created_at, c.updated_at, c.created_at) DESC
            LIMIT 300
        `, [search, type, userId, from, to]);

        res.json({ success: true, conversations: result.rows });
    } catch (error) {
        console.error("Admin sohbet denetim listesi:", error);
        res.status(500).json({
            success: false,
            message: "Sohbet listesi alınamadı."
        });
    }
});

router.get("/audit/conversations/:id/messages", async (req, res) => {
    const conversationId = req.params.id;

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) {
        return res.status(400).json({ success: false, message: "Sohbet numarası geçersiz." });
    }

    try {
        const exists = await pool.query(
            "SELECT id, title, type FROM conversations WHERE id = $1",
            [conversationId]
        );

        if (!exists.rowCount) {
            return res.status(404).json({ success: false, message: "Sohbet bulunamadı." });
        }

        const search = String(req.query.search || "").trim().slice(0, 500);
        const senderId = String(req.query.senderId || "").trim();
        const from = String(req.query.from || "").trim();
        const to = String(req.query.to || "").trim();
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

        // Her mesaj incelemesi yönetici denetim kayıtlarına yazılır.
        await pool.query(`
            INSERT INTO admin_audit_logs
                (admin_id, action, target_type, target_id, details, ip_address)
            VALUES ($1, 'message_content_view', 'conversation', $2, $3::jsonb, $4)
        `, [
            req.user.id,
            conversationId,
            JSON.stringify({
                search: search || null,
                sender_id: senderId || null,
                from: from || null,
                to: to || null,
                limit,
                offset
            }),
            req.ip
        ]);

        const result = await pool.query(`
            SELECT
                m.id,
                m.conversation_id,
                m.sender_id,
                COALESCE(u.full_name, u.username, 'Bilinmeyen kullanıcı') AS sender_name,
                u.username,
                u.avatar_url,
                m.message_type,
                m.content,
                m.attachment_url,
                m.attachment_name,
                m.attachment_size,
                m.reply_to,
                m.is_edited,
                m.deleted_at,
                m.created_at,
                m.updated_at,
                reply.content AS reply_content,
                reply_user.full_name AS reply_sender,
                COALESCE(read_info.read_count, 0)::int AS read_count,
                COALESCE(read_info.readers, '[]'::json) AS readers
            FROM messages m
            LEFT JOIN users u ON u.id = m.sender_id
            LEFT JOIN messages reply ON reply.id = m.reply_to
            LEFT JOIN users reply_user ON reply_user.id = reply.sender_id
            LEFT JOIN LATERAL (
                SELECT
                    COUNT(*) AS read_count,
                    json_agg(json_build_object(
                        'user_id', mr.user_id,
                        'username', ru.username,
                        'full_name', ru.full_name,
                        'read_at', mr.read_at
                    ) ORDER BY mr.read_at) AS readers
                FROM message_reads mr
                LEFT JOIN users ru ON ru.id = mr.user_id
                WHERE mr.message_id = m.id
            ) read_info ON TRUE
            WHERE m.conversation_id = $1
              AND ($2 = '' OR
                   COALESCE(m.content, '') ILIKE '%' || $2 || '%' OR
                   COALESCE(m.attachment_name, '') ILIKE '%' || $2 || '%')
              AND ($3 = '' OR m.sender_id::text = $3)
              AND ($4 = '' OR m.created_at >= $4::date)
              AND ($5 = '' OR m.created_at < ($5::date + INTERVAL '1 day'))
            ORDER BY m.created_at DESC
            LIMIT $6 OFFSET $7
        `, [conversationId, search, senderId, from, to, limit, offset]);

        const participants = await pool.query(`
            SELECT u.id, u.username, u.full_name, u.avatar_url, u.role,
                   cm.joined_at, cm.left_at, cm.last_read_at
            FROM conversation_members cm
            JOIN users u ON u.id = cm.user_id
            WHERE cm.conversation_id = $1
            ORDER BY cm.joined_at
        `, [conversationId]);

        const count = await pool.query(`
            SELECT COUNT(*)::int AS total
            FROM messages m
            WHERE m.conversation_id = $1
              AND ($2 = '' OR
                   COALESCE(m.content, '') ILIKE '%' || $2 || '%' OR
                   COALESCE(m.attachment_name, '') ILIKE '%' || $2 || '%')
              AND ($3 = '' OR m.sender_id::text = $3)
              AND ($4 = '' OR m.created_at >= $4::date)
              AND ($5 = '' OR m.created_at < ($5::date + INTERVAL '1 day'))
        `, [conversationId, search, senderId, from, to]);

        res.json({
            success: true,
            conversation: exists.rows[0],
            participants: participants.rows,
            messages: result.rows,
            total: count.rows[0].total,
            limit,
            offset
        });
    } catch (error) {
        console.error("Admin mesaj denetimi:", error);
        res.status(500).json({
            success: false,
            message: "Mesaj kayıtları alınamadı."
        });
    }
});
router.get("/status-count", async (req, res) => {
    try {
        const result = await pool.query("SELECT COUNT(*)::int AS total FROM statuses");
        res.json({ success: true, total: result.rows[0].total });
    } catch (error) {
        console.error("Paylaşılan durum sayısı alınamadı:", error);
        res.status(500).json({ success: false, message: "Durum sayısı alınamadı." });
    }
});
router.get('/statuses',async(req,res)=>{try{const r=await pool.query('SELECT s.id,s.user_id,s.text,s.media_url,s.media_type,s.created_at,s.expires_at,u.username,u.full_name,(SELECT COUNT(*)::int FROM status_views v WHERE v.status_id=s.id) AS views_count FROM statuses s JOIN users u ON u.id=s.user_id ORDER BY s.created_at DESC LIMIT 500');res.json({success:true,statuses:r.rows});}catch(e){console.error(e);res.status(500).json({success:false,message:'Durumlar alınamadı.'});}});
router.get('/statuses/:id/viewers',async(req,res)=>{try{const exists=await pool.query('SELECT id FROM statuses WHERE id=$1',[req.params.id]);if(!exists.rowCount)return res.status(404).json({success:false,message:'Durum bulunamadı.'});const r=await pool.query('SELECT u.id,u.username,u.full_name,u.avatar_url,v.viewed_at FROM status_views v JOIN users u ON u.id=v.viewer_id WHERE v.status_id=$1 ORDER BY v.viewed_at DESC',[req.params.id]);res.json({success:true,viewers:r.rows});}catch(e){console.error('Durum görüntüleyenleri:',e);res.status(500).json({success:false,message:'Görüntüleyenler alınamadı.'});}});
router.delete('/statuses/:id',async(req,res)=>{try{const r=await pool.query('DELETE FROM statuses WHERE id=$1 RETURNING media_url',[req.params.id]);if(!r.rowCount)return res.status(404).json({success:false,message:'Durum bulunamadı.'});if(r.rows[0].media_url)await supabase.storage.from(bucketName).remove(['statuses/'+r.rows[0].media_url]);res.json({success:true,message:'Durum silindi.'});}catch(e){console.error(e);res.status(500).json({success:false,message:'Durum silinemedi.'});}});
router.put('/users/:id/status-restriction',async(req,res)=>{const permanent=req.body.permanent===true,release=req.body.release===true,hours=Number(req.body.duration_hours);if(!release&&!permanent&&(!Number.isInteger(hours)||hours<1||hours>8760))return res.status(400).json({success:false,message:'Süre 1 saat ile 365 gün arasında olmalıdır.'});try{const r=await pool.query('UPDATE users SET status_block_permanent=$2,status_blocked_until=CASE WHEN $2 OR $3 THEN NULL ELSE NOW()+make_interval(hours=>$4) END,status_block_reason=CASE WHEN $3 THEN NULL ELSE $5 END WHERE id=$1 AND role<>$6 RETURNING id,username,status_block_permanent,status_blocked_until',[req.params.id,permanent&&!release,release,hours||null,String(req.body.reason||'Yönetici kararı').slice(0,250),'admin']);if(!r.rowCount)return res.status(404).json({success:false,message:'Kullanıcı bulunamadı veya yönetici hesabı.'});res.json({success:true,user:r.rows[0],message:release?'Engel kaldırıldı.':permanent?'Kalıcı paylaşım engeli uygulandı.':hours+' saat paylaşım engeli uygulandı.'});}catch(e){console.error(e);res.status(500).json({success:false,message:'Engel kaydedilemedi.'});}});

router.get("/access-logs", async (req, res) => {
    try {
        const search = String(req.query.search || "").trim().slice(0, 120);
        const state = ["active", "ended", "expired"].includes(String(req.query.state || "")) ? String(req.query.state) : "";
        const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || "")) ? String(req.query.from) : "";
        const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || "")) ? String(req.query.to) : "";
        const filters = `
            FROM user_sessions s
            JOIN users u ON u.id = s.user_id
            WHERE ($1 = '' OR u.username ILIKE '%' || $1 || '%' OR COALESCE(u.full_name,'') ILIKE '%' || $1 || '%')
              AND ($2 = '' OR s.created_at >= $2::date)
              AND ($3 = '' OR s.created_at < ($3::date + INTERVAL '1 day'))
        `;
        const [statsResult, logsResult] = await Promise.all([
            pool.query(`
                SELECT COUNT(*)::int AS total,
                       COUNT(*) FILTER (WHERE s.revoked_at IS NULL AND s.expires_at > NOW())::int AS active,
                       COUNT(*) FILTER (WHERE s.revoked_at IS NOT NULL OR s.expires_at <= NOW())::int AS closed
                ${filters}
            `, [search, from, to]),
            pool.query(`
                SELECT s.id, s.user_id, s.created_at, s.revoked_at, s.expires_at,
                       u.username, u.full_name, u.role,
                       CASE WHEN s.revoked_at IS NOT NULL THEN 'ended'
                            WHEN s.expires_at <= NOW() THEN 'expired'
                            ELSE 'active' END AS state,
                       GREATEST(0, EXTRACT(EPOCH FROM (
                         COALESCE(s.revoked_at, LEAST(NOW(), s.expires_at)) - s.created_at
                       )))::bigint AS duration_seconds
                ${filters}
                  AND ($4 = '' OR
                       CASE WHEN s.revoked_at IS NOT NULL THEN 'ended'
                            WHEN s.expires_at <= NOW() THEN 'expired'
                            ELSE 'active' END = $4)
                ORDER BY s.created_at DESC
                LIMIT 500
            `, [search, from, to, state])
        ]);
        res.json({ success: true, stats: statsResult.rows[0], logs: logsResult.rows });
    } catch (error) {
        console.error("Giriş / çıkış kayıtları alınamadı:", error);
        res.status(500).json({ success: false, message: "Giriş / çıkış kayıtları alınamadı." });
    }
});

module.exports = router;

