const webpush = require("web-push");
const pool = require("../config/database");

let configured = false;

function configurePush() {
    if (configured) return true;

    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    const subject = process.env.VAPID_SUBJECT;

    if (!publicKey || !privateKey || !subject) return false;

    webpush.setVapidDetails(subject, publicKey, privateKey);
    configured = true;
    return true;
}

async function sendPushNotification(userId, payload) {
    if (!configurePush()) {
        console.warn("Push bildirimi gönderilemedi: VAPID ayarları eksik.");
        return;
    }

    const result = await pool.query(
        "SELECT endpoint, subscription FROM push_subscriptions WHERE user_id = $1",
        [userId]
    );

    await Promise.all(result.rows.map(async row => {
        try {
            await webpush.sendNotification(
                row.subscription,
                JSON.stringify(payload),
                {
                    TTL: payload.type === "call" ? 45 : 3600,
                    urgency: payload.type === "call" ? "high" : "normal"
                }
            );
        } catch (error) {
            console.error("Push gönderim hatası:", error.statusCode || error.message);

            if (error.statusCode === 404 || error.statusCode === 410) {
                await pool.query(
                    "DELETE FROM push_subscriptions WHERE endpoint = $1",
                    [row.endpoint]
                );
            }
        }
    }));
}

module.exports = {
    configurePush,
    sendPushNotification
};