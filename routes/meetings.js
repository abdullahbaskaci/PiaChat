const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const pool = require("../config/database");
const auth = require("../middleware/auth");
const router = express.Router();
router.use(auth);

function livekit() {
    const url = String(process.env.LIVEKIT_URL || "").trim();
    const key = String(process.env.LIVEKIT_API_KEY || "").trim();
    const secret = String(process.env.LIVEKIT_API_SECRET || "").trim();
    return url && key && secret ? { url, key, secret } : null;
}
function apiUrl(url) {
    return url.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/+$/, "");
}
async function roomRequest(config, action, body) {
    const token = jwt.sign({ video: { roomCreate: true, roomAdmin: true } }, config.secret, {
        algorithm: "HS256", issuer: config.key, subject: "piachat-server", expiresIn: "5m"
    });
    const response = await fetch(apiUrl(config.url) + "/twirp/livekit.RoomService/" + action, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(body)
    });
    const raw = await response.text();
    if (!response.ok) throw new Error("LiveKit yanıtı: " + response.status + " " + raw.slice(0, 180));
    return raw ? JSON.parse(raw) : {};
}

router.get("/config", (req, res) => {
    const config = livekit();
    res.set("Cache-Control", "no-store");
    res.json({ success: true, enabled: !!config, url: config?.url || null });
});

router.get("/", async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT m.id,m.code,m.title,m.room_type,m.visibility,m.max_participants,m.status,m.scheduled_at,m.created_at,u.full_name AS host_name,(m.host_id=$1) AS is_host FROM meeting_rooms m JOIN users u ON u.id=m.host_id WHERE m.host_id=$1 OR (m.visibility='link' AND m.status<>'ended') ORDER BY CASE WHEN m.status='live' THEN 0 ELSE 1 END,m.created_at DESC LIMIT 100",
            [req.user.id]
        );
        res.json({ success: true, rooms: result.rows });
    } catch (error) {
        console.error("Toplantı listesi:", error);
        res.status(500).json({ success: false, message: "Toplantılar yüklenemedi." });
    }
});

router.post("/", async (req, res) => {
    const title = String(req.body.title || "").trim().slice(0, 120);
    const type = req.body.room_type === "webinar" ? "webinar" : "meeting";
    const visibility = req.body.visibility === "private" ? "private" : "link";
    const capacity = Math.max(2, Math.min(1000, Number.parseInt(req.body.max_participants, 10) || 100));
    if (!title) return res.status(400).json({ success: false, message: "Toplantı adı gerekli." });
    const config = livekit();
    if (!config) return res.status(503).json({ success: false, code: "LIVEKIT_NOT_CONFIGURED", message: "Toplantı altyapısını etkinleştirmek için LiveKit sunucu anahtarları gerekli." });
    const code = crypto.randomBytes(9).toString("base64url");
    try {
        await roomRequest(config, "CreateRoom", {
            name: code, emptyTimeout: 300, maxParticipants: capacity,
            metadata: JSON.stringify({ title, hostId: req.user.id, roomType: type })
        });
        const result = await pool.query(
            "INSERT INTO meeting_rooms(code,title,host_id,room_type,visibility,max_participants,status,started_at) VALUES($1,$2,$3,$4,$5,$6,'live',NOW()) RETURNING id,code,title,room_type,visibility,max_participants,status,created_at",
            [code, title, req.user.id, type, visibility, capacity]
        );
        res.status(201).json({ success: true, room: { ...result.rows[0], is_host: true }, invite_url: "/meetings.html?room=" + encodeURIComponent(code) });
    } catch (error) {
        console.error("Toplantı oluşturma:", error);
        res.status(502).json({ success: false, message: "Toplantı odası oluşturulamadı. Canlı sunucu ayarlarını kontrol edin." });
    }
});

router.post("/:code/token", async (req, res) => {
    const config = livekit();
    if (!config) return res.status(503).json({ success: false, code: "LIVEKIT_NOT_CONFIGURED", message: "Canlı toplantı sunucusu yapılandırılmamış." });
    try {
        const result = await pool.query(
            "SELECT m.*,u.full_name AS host_name FROM meeting_rooms m JOIN users u ON u.id=m.host_id WHERE m.code=$1 AND m.status<>'ended'",
            [String(req.params.code || "")]
        );
        if (!result.rowCount) return res.status(404).json({ success: false, message: "Toplantı bulunamadı veya sona erdi." });
        const room = result.rows[0];
        if (room.visibility === "private" && room.host_id !== req.user.id) return res.status(403).json({ success: false, message: "Bu oda özel." });
        const token = jwt.sign({
            name: req.user.full_name || req.user.username,
            video: { roomJoin: true, room: room.code, canPublish: true, canSubscribe: true, canPublishData: true }
        }, config.secret, { algorithm: "HS256", issuer: config.key, subject: String(req.user.id), expiresIn: "2h" });
        res.json({ success: true, token, url: config.url, room: {
            code: room.code, title: room.title, room_type: room.room_type,
            max_participants: room.max_participants, host_name: room.host_name, is_host: room.host_id === req.user.id
        }});
    } catch (error) {
        console.error("Toplantıya katılma:", error);
        res.status(500).json({ success: false, message: "Toplantı bağlantısı hazırlanamadı." });
    }
});

router.post("/:code/end", async (req, res) => {
    try {
        const result = await pool.query(
            "UPDATE meeting_rooms SET status='ended',ended_at=NOW() WHERE code=$1 AND host_id=$2 AND status<>'ended' RETURNING code",
            [String(req.params.code || ""), req.user.id]
        );
        if (!result.rowCount) return res.status(404).json({ success: false, message: "Toplantı bulunamadı veya bitirme yetkiniz yok." });
        const config = livekit();
        if (config) {
            try { await roomRequest(config, "DeleteRoom", { room: result.rows[0].code }); }
            catch (error) { console.warn("LiveKit oda kapatma:", error.message); }
        }
        res.json({ success: true });
    } catch (error) {
        console.error("Toplantıyı bitirme:", error);
        res.status(500).json({ success: false, message: "Toplantı bitirilemedi." });
    }
});
module.exports = router;
