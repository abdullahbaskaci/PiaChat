const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const rateLimit = require("express-rate-limit");
const pool = require("../config/database");
const auth = require("../middleware/auth");
const { supabase, bucketName } = require("../services/storage");
const { logAccessEvent } = require("../services/access-logger");

const router = express.Router();
const avatarUploadDir = path.join(__dirname, "..", "uploads");

if (!fs.existsSync(avatarUploadDir)) {
    fs.mkdirSync(avatarUploadDir, { recursive: true });
}

const avatarUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const valid = {
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
            ".webp": "image/webp"
        };

        if (valid[ext] !== file.mimetype) {
            return cb(new Error("Yalnizca JPG, PNG ve WEBP fotograf yukleyebilirsiniz."));
        }

        cb(null, true);
    }
});
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: "Çok fazla giriş denemesi. Lütfen bekleyin."
    }
});

const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false
});

const cookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/"
};

router.post("/register", registerLimiter, async (req, res) => {
    try {
        const fullName = String(req.body.fullName || "").trim();
        const username = String(req.body.username || "").trim().toLowerCase();
        const phone = String(req.body.phone || "").replace(/\D/g, "");
        const password = String(req.body.password || "");
        const passwordConfirm = String(req.body.passwordConfirm || "");
        const termsAccepted = req.body.termsAccepted === true;

        if (!fullName || !username || !phone || !password || !passwordConfirm) {
            return res.status(400).json({ success: false, message: "Tüm zorunlu alanları doldurun." });
        }

        if (fullName.length > 150 || !/^[a-z0-9_.-]{3,50}$/.test(username)) {
            return res.status(400).json({ success: false, message: "Ad soyad veya kullanıcı adı geçersiz." });
        }

        if (phone.length < 10 || phone.length > 15) {
            return res.status(400).json({ success: false, message: "Geçerli bir telefon numarası girin." });
        }

        if (password.length < 8 || !/[A-Z]/.test(password) ||
            !/[a-z]/.test(password) || !/[0-9]/.test(password) ||
            !/[^A-Za-z0-9]/.test(password)) {
            return res.status(400).json({
                success: false,
                message: "Şifre en az 8 karakter; büyük/küçük harf, rakam ve özel karakter içermelidir."
            });
        }

        if (password !== passwordConfirm) {
            return res.status(400).json({ success: false, message: "Şifreler eşleşmiyor." });
        }

        if (!termsAccepted) {
            return res.status(400).json({ success: false, message: "Kullanım koşullarını kabul etmelisiniz." });
        }

        const passwordHash = await bcrypt.hash(password, 12);

        await pool.query(`
            INSERT INTO users
                (username, password_hash, full_name, phone, role, is_active, approval_status)
            VALUES ($1, $2, $3, $4, 'user', FALSE, 'pending')
        `, [username, passwordHash, fullName, phone]);

        return res.status(201).json({
            success: true,
            message: "Başvurunuz alındı. Yönetici onayından sonra giriş yapabilirsiniz."
        });

    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Bu kullanıcı adı veya telefon numarası zaten kayıtlı."
            });
        }

        console.error("Kayıt hatası:", error);
        return res.status(500).json({
            success: false,
            message: "Kayıt sırasında sunucu hatası oluştu."
        });
    }
});

router.post("/login", loginLimiter, async (req, res) => {
    let client;
    let transactionOpen = false;
    try {
        const username = String(req.body.username || "").trim();
        const password = String(req.body.password || "");
        if (!username || !password) {
            await logAccessEvent(req, "login_failed", { username, details: { reason: "missing_credentials" } });
            return res.status(400).json({ success: false, message: "Kullanıcı adı ve şifre zorunludur." });
        }
        const result = await pool.query(`
            SELECT id, username, password_hash, full_name, role, is_active, approval_status
            FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM($1)) LIMIT 1
        `, [username]);
        if (!result.rowCount) {
            await logAccessEvent(req, "login_failed", { username, details: { reason: "unknown_username" } });
            return res.status(401).json({ success: false, message: "Kullanıcı adı veya şifre hatalı." });
        }
        const user = result.rows[0];
        if (user.approval_status === "pending") {
            await logAccessEvent(req, "login_denied", { userId: user.id, username: user.username, details: { reason: "approval_pending" } });
            return res.status(403).json({ success: false, message: "Başvurunuz yönetici onayı bekliyor." });
        }
        if (user.approval_status === "rejected") {
            await logAccessEvent(req, "login_denied", { userId: user.id, username: user.username, details: { reason: "approval_rejected" } });
            return res.status(403).json({ success: false, message: "Üyelik başvurunuz reddedildi." });
        }
        if (!user.is_active) {
            await logAccessEvent(req, "login_denied", { userId: user.id, username: user.username, details: { reason: "account_disabled" } });
            return res.status(403).json({ success: false, message: "Bu kullanıcı hesabı devre dışı." });
        }
        const validPassword = await bcrypt.compare(password, user.password_hash);
        if (!validPassword) {
            await logAccessEvent(req, "login_failed", { userId: user.id, username: user.username, details: { reason: "wrong_password" } });
            return res.status(401).json({ success: false, message: "Kullanıcı adı veya şifre hatalı." });
        }

        const rememberMe = req.body.rememberMe === true;
        const sessionDuration = rememberMe ? "30d" : (process.env.JWT_EXPIRES_IN || "8h");
        const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: sessionDuration });
        const decoded = jwt.decode(token);
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

        client = await pool.connect();
        await client.query("BEGIN");
        transactionOpen = true;
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [String(user.id)]);

        const currentToken = req.cookies?.piachat_session;
        const currentTokenHash = currentToken
            ? crypto.createHash("sha256").update(currentToken).digest("hex")
            : null;
        const activeSessions = await client.query(`
            SELECT token_hash FROM user_sessions
            WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
            FOR UPDATE
        `, [user.id]);

        // Doğru kullanıcı adı ve şifreyle yeni giriş yapıldığında eski cihaz oturumlarını sonlandır.
        // Kullanıcı tek cihazda aktif kalır; eski cihazlardaki tokenlar artık geçersizdir.
        if (activeSessions.rows.length) {
            await client.query(`
                UPDATE user_sessions
                SET revoked_at = NOW()
                WHERE user_id = $1
                  AND revoked_at IS NULL
                  AND expires_at > NOW()
            `, [user.id]);
        }

        if (currentTokenHash) {
            await client.query(`
                UPDATE user_sessions SET revoked_at = NOW()
                WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL
            `, [user.id, currentTokenHash]);
        }
        await client.query(`
            INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)
        `, [user.id, tokenHash, new Date(decoded.exp * 1000)]);
        await client.query(`
            UPDATE users SET last_seen_at = NOW(), updated_at = NOW() WHERE id = $1
        `, [user.id]);
        await client.query("COMMIT");
        transactionOpen = false;
        await logAccessEvent(req, "login_success", { userId: user.id, username: user.username, details: { remember_me: rememberMe, session_duration: sessionDuration } });

        const cookieConfig = { ...cookieOptions };
        if (rememberMe) cookieConfig.maxAge = decoded.exp * 1000 - Date.now();
        res.cookie("piachat_session", token, cookieConfig);
        res.json({
            success: true,
            message: "Giriş başarılı.",
            user: { id: user.id, username: user.username, full_name: user.full_name, role: user.role }
        });
    } catch (error) {
        if (client && transactionOpen) {
            try { await client.query("ROLLBACK"); } catch (_) {}
        }
        console.error("Giriş hatası:", error);
        await logAccessEvent(req, "login_error", { username: String(req.body.username || "").trim(), details: { reason: "server_error" } });
        res.status(500).json({ success: false, message: "Giriş sırasında sunucu hatası oluştu." });
    } finally {
        if (client) client.release();
    }
});

router.get("/me", auth, (req, res) => {
    res.json({
        success: true,
        user: req.user
    });
});

router.post("/logout", async (req, res) => {
 try {
  const token=req.cookies?.piachat_session;
  if(token){
   const hash=crypto.createHash("sha256").update(token).digest("hex");
   const result=await pool.query(`UPDATE user_sessions SET revoked_at=NOW() WHERE token_hash=$1 AND revoked_at IS NULL RETURNING user_id`,[hash]);
   if(result.rowCount){
    const user=await pool.query("SELECT username FROM users WHERE id=$1",[result.rows[0].user_id]);
    await logAccessEvent(req,"logout",{userId:result.rows[0].user_id,username:user.rows[0]?.username,details:{reason:"user_logout"}});
   }
  }
  res.clearCookie("piachat_session",cookieOptions);
  res.json({success:true,message:"Oturum kapatıldı."});
 }catch(error){console.error("Çıkış hatası:",error);res.status(500).json({success:false,message:"Çıkış işlemi tamamlanamadı."});}
});

router.patch("/profile", auth, async (req, res) => {
    try {
        const fullName = String(req.body.full_name || "").trim();

        if (!fullName) {
            return res.status(400).json({
                success: false,
                message: "Ad soyad bos birakilamaz."
            });
        }

        if (fullName.length > 150) {
            return res.status(400).json({
                success: false,
                message: "Ad soyad en fazla 150 karakter olabilir."
            });
        }

        const result = await pool.query(`
            UPDATE users
            SET full_name = $1,
                updated_at = NOW()
            WHERE id = $2
            RETURNING id, username, full_name, avatar_url, role
        `, [fullName, req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Kullanici bulunamadi."
            });
        }

        res.json({
            success: true,
            message: "Profil bilgileri guncellendi.",
            user: result.rows[0]
        });
    } catch (error) {
        console.error("Profil guncelleme hatasi:", error);

        res.status(500).json({
            success: false,
            message: "Profil guncellenemedi."
        });
    }
});
router.post("/avatar", auth, (req, res, next) => {
    avatarUpload.single("avatar")(req, res, error => {
        if (error) {
            return res.status(400).json({
                success: false,
                message: error.message
            });
        }
        next();
    });
}, async (req, res) => {
    if (!req.file) {
        return res.status(400).json({
            success: false,
            message: "Fotograf secilmedi."
        });
    }

    let newStoragePath = null;

    try {
        const ext = path.extname(req.file.originalname).toLowerCase();
        const filename = crypto.randomUUID() + ext;
        newStoragePath = "avatars/" + filename;

        const avatarUrl = "/api/auth/avatar/" + filename;

        const { error: uploadError } = await supabase.storage
            .from(bucketName)
            .upload(newStoragePath, req.file.buffer, {
                contentType: req.file.mimetype,
                upsert: false
            });

        if (uploadError) {
            throw uploadError;
        }

        const result = await pool.query(`
            UPDATE users
            SET avatar_url = $1,
                updated_at = NOW()
            WHERE id = $2
            RETURNING id, username, full_name, avatar_url, role
        `, [avatarUrl, req.user.id]);

        if (!result.rowCount) {
            throw new Error("Kullanici bulunamadi.");
        }

        const oldUrl = req.user.avatar_url;
        const oldMatch = typeof oldUrl === "string"
            ? oldUrl.match(/^\/api\/auth\/avatar\/([a-f0-9-]{36}\.(jpg|jpeg|png|webp))$/i)
            : null;

        if (oldMatch) {
            const oldFilename = oldMatch[1];

            const { error: removeError } = await supabase.storage
                .from(bucketName)
                .remove(["avatars/" + oldFilename]);

            if (removeError) {
                console.error("Eski profil fotografi Storage'dan silinemedi:", removeError.message);
            }

            const oldPath = path.join(avatarUploadDir, oldFilename);
            if (fs.existsSync(oldPath)) {
                fs.unlink(oldPath, () => {});
            }
        }

        res.json({
            success: true,
            message: "Profil fotografi guncellendi.",
            user: result.rows[0]
        });

    } catch (error) {
        if (newStoragePath) {
            const { error: removeError } = await supabase.storage
                .from(bucketName)
                .remove([newStoragePath]);

            if (removeError) {
                console.error("Yeni profil fotografi temizlenemedi:", removeError.message);
            }
        }

        console.error("Profil fotografi hatasi:", error);
        res.status(500).json({
            success: false,
            message: "Profil fotografi kaydedilemedi."
        });
    }
});

router.get("/avatar/:filename", auth, async (req, res) => {
    try {
        const filename = req.params.filename;

        if (!/^[a-f0-9-]{36}\.(jpg|jpeg|png|webp)$/i.test(filename)) {
            return res.status(400).send("Gecersiz fotograf adi.");
        }

        const avatarUrl = "/api/auth/avatar/" + filename;
        const result = await pool.query(
            "SELECT 1 FROM users WHERE avatar_url = $1 LIMIT 1",
            [avatarUrl]
        );

        if (!result.rowCount) {
            return res.status(404).send("Fotograf bulunamadi.");
        }

        let fileBuffer = null;

        const { data, error } = await supabase.storage
            .from(bucketName)
            .download("avatars/" + filename);

        if (!error && data) {
            fileBuffer = Buffer.from(await data.arrayBuffer());
        } else {
            // Eski yerel fotoğraflar için geriye dönük destek.
            const filePath = path.join(avatarUploadDir, filename);

            if (fs.existsSync(filePath)) {
                fileBuffer = fs.readFileSync(filePath);
            }
        }

        if (!fileBuffer) {
            return res.status(404).send("Fotograf dosyasi bulunamadi.");
        }

        const mime = {
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
            ".webp": "image/webp"
        }[path.extname(filename).toLowerCase()];

        res.setHeader("Content-Type", mime);
        res.setHeader("Content-Length", fileBuffer.length);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.send(fileBuffer);

    } catch (error) {
        console.error("Profil fotografi goruntuleme hatasi:", error);
        res.status(500).send("Fotograf acilamadi.");
    }
});

router.delete("/avatar", auth, async (req, res) => {
    try {
        const oldUrl = req.user.avatar_url;

        const result = await pool.query(`
            UPDATE users
            SET avatar_url = NULL,
                updated_at = NOW()
            WHERE id = $1
            RETURNING id, username, full_name, avatar_url, role
        `, [req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Kullanici bulunamadi."
            });
        }

        const match = typeof oldUrl === "string"
            ? oldUrl.match(/^\/api\/auth\/avatar\/([a-f0-9-]{36}\.(jpg|jpeg|png|webp))$/i)
            : null;

        if (match) {
            const filename = match[1];

            const { error: removeError } = await supabase.storage
                .from(bucketName)
                .remove(["avatars/" + filename]);

            if (removeError) {
                console.error("Profil fotografi Storage'dan silinemedi:", removeError.message);
            }

            const filePath = path.join(avatarUploadDir, filename);
            if (fs.existsSync(filePath)) {
                fs.unlink(filePath, error => {
                    if (error) console.error("Eski profil fotografi silinemedi:", error);
                });
            }
        }

        res.json({
            success: true,
            message: "Profil fotografi kaldirildi.",
            user: result.rows[0]
        });

    } catch (error) {
        console.error("Profil fotografi kaldirma hatasi:", error);
        res.status(500).json({
            success: false,
            message: "Profil fotografi kaldirilamadi."
        });
    }
});
module.exports = router;

