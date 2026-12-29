const express = require("express");
const bcrypt = require("bcrypt");
const pool = require("../config/database");
const auth = require("../middleware/auth");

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

module.exports = router;

