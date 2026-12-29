const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const pool = require("../config/database");
const auth = require("../middleware/auth");
const { supabase, bucketName } = require("../services/storage");

const router = express.Router();

const uploadDir = path.join(__dirname, "..", "uploads");

if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const allowed = {
    ".jpg": ["image/jpeg"],
    ".jpeg": ["image/jpeg"],
    ".png": ["image/png"],
    ".gif": ["image/gif"],
    ".webp": ["image/webp"],
    ".pdf": ["application/pdf"],
    ".doc": ["application/msword"],
    ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ".xls": ["application/vnd.ms-excel"],
    ".xlsx": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ".mp4": ["video/mp4"],
    ".webm": ["video/webm"],
    ".mov": ["video/quicktime"],
    ".mp3": ["audio/mpeg"],
    ".wav": ["audio/wav", "audio/x-wav"],
    ".m4a": ["audio/mp4", "audio/x-m4a"],
    ".ogg": ["audio/ogg"]
};

// Dosyalar artık bellekte alınır; kalıcı olarak Supabase Storage'a yazılır.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024,
        files: 1
    },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const mime = allowed[ext];

        if (!mime || !mime.includes(file.mimetype)) {
            return cb(new Error("Bu dosya türüne izin verilmiyor."));
        }

        cb(null, true);
    }
});

router.use(auth);

// Sohbet üyeliğini kontrol et
async function checkMembership(req, res, next) {
    try {
        const result = await pool.query(
            `SELECT 1
             FROM conversation_members
             WHERE conversation_id = $1
               AND user_id = $2
               AND left_at IS NULL`,
            [req.params.conversationId, req.user.id]
        );

        if (!result.rowCount) {
            return res.status(403).json({
                success: false,
                message: "Bu sohbetin üyesi değilsiniz."
            });
        }

        next();

    } catch (error) {
        console.error("Sohbet üyelik kontrolü:", error);

        res.status(500).json({
            success: false,
            message: "Sohbet kontrolü yapılamadı."
        });
    }
}

// Dosya yükleme ve mesaj oluşturma
router.post(
    "/:conversationId",
    checkMembership,
    (req, res, next) => {
        upload.single("file")(req, res, error => {
            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message
                });
            }

            next();
        });
    },
    async (req, res) => {
        let storagePath = null;
        let storageUploaded = false;
        let messageCreated = false;

        try {
            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: "Dosya seçilmedi."
                });
            }

            const ext = path.extname(req.file.originalname).toLowerCase();
            const filename = crypto.randomUUID() + ext;

            storagePath = "attachments/" + filename;

            const isImage = [
                ".jpg",
                ".jpeg",
                ".png",
                ".gif",
                ".webp"
            ].includes(ext);

            const isVideo = [".mp4", ".webm", ".mov"].includes(ext);
            const isAudio = [".mp3", ".wav", ".m4a", ".ogg"].includes(ext);

            const messageType = isImage
                ? "image"
                : isVideo
                    ? "video"
                    : isAudio
                        ? "audio"
                        : "file";
            const fileName = path.basename(req.file.originalname);
            const caption = String(req.body.caption || "").trim().slice(0, 1000);

            // Dosyayı özel Supabase Storage alanına yükle.
            const { error: uploadError } = await supabase.storage
                .from(bucketName)
                .upload(storagePath, req.file.buffer, {
                    contentType: req.file.mimetype,
                    upsert: false
                });

            if (uploadError) {
                throw uploadError;
            }

            storageUploaded = true;

            // Mevcut veritabanı alanları ve dosya adı yapısı korunur.
            const result = await pool.query(
                `INSERT INTO messages
                    (
                        conversation_id,
                        sender_id,
                        message_type,
                        content,
                        attachment_url,
                        attachment_name,
                        attachment_size,
                        created_at,
                        updated_at
                    )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
                 RETURNING *`,
                [
                    req.params.conversationId,
                    req.user.id,
                    messageType,
                    caption || null,
                    filename,
                    fileName,
                    req.file.size
                ]
            );

            messageCreated = true;

            await pool.query(
                `UPDATE conversations
                 SET updated_at = NOW()
                 WHERE id = $1`,
                [req.params.conversationId]
            );

            const message = result.rows[0];

            // Sohbetteki diğer kullanıcılara bildir.
            const io = req.app.get("io");

            if (io) {
                io.to("conversation:" + req.params.conversationId)
                    .emit("new_message", message);
            }

            res.json({
                success: true,
                message
            });

        } catch (error) {
            console.error("Dosya gönderme hatası:", error);

            // Mesaj kaydı oluşmadıysa yüklenen dosyayı temizle.
            if (storageUploaded && storagePath && !messageCreated) {
                const { error: removeError } = await supabase.storage
                    .from(bucketName)
                    .remove([storagePath]);

                if (removeError) {
                    console.error("Yüklenen dosya temizlenemedi:", removeError.message);
                }
            }

            res.status(500).json({
                success: false,
                message: "Dosya gönderilemedi."
            });
        }
    }
);

// Dosyayı yalnızca ilgili sohbetin üyeleri açabilir.
router.get("/file/:filename", async (req, res) => {
    try {
        const filename = req.params.filename;

        if (!/^[a-f0-9-]{36}\.[a-z0-9]+$/i.test(filename)) {
            return res.status(400).send("Geçersiz dosya adı.");
        }

        const result = await pool.query(
            `SELECT
                m.attachment_name,
                m.message_type,
                m.conversation_id
             FROM messages m
             INNER JOIN conversation_members cm
                ON cm.conversation_id = m.conversation_id
             WHERE m.attachment_url = $1
               AND cm.user_id = $2
               AND cm.left_at IS NULL
             LIMIT 1`,
            [filename, req.user.id]
        );

        if (!result.rowCount) {
            return res.status(404).send(
                "Dosya bulunamadı veya erişim izniniz yok."
            );
        }

        const file = result.rows[0];
        const ext = path.extname(filename).toLowerCase();
        const mime = allowed[ext]?.[0] || "application/octet-stream";

        let fileBuffer = null;

        // Önce Supabase Storage'dan oku.
        const { data, error } = await supabase.storage
            .from(bucketName)
            .download("attachments/" + filename);

        if (!error && data) {
            fileBuffer = Buffer.from(await data.arrayBuffer());
        } else {
            // Eski yerel dosyalar için geriye dönük uyumluluk.
            const filePath = path.join(uploadDir, filename);

            if (fs.existsSync(filePath)) {
                fileBuffer = fs.readFileSync(filePath);
            }
        }

        if (!fileBuffer) {
            return res.status(404).send("Dosya sunucuda bulunamadı.");
        }

        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Type", mime);

        if (["image", "video", "audio"].includes(file.message_type)) {
            res.setHeader("Content-Disposition", "inline");
        } else {
            const safeName = encodeURIComponent(file.attachment_name || filename);
            res.setHeader(
                "Content-Disposition",
                "attachment; filename*=UTF-8''" + safeName
            );
        }

        res.send(fileBuffer);

    } catch (error) {
        console.error("Dosya açma hatası:", error);

        res.status(500).send("Dosya açılamadı.");
    }
});

module.exports = router;
