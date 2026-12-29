const express = require("express");
const pool = require("../config/database");
const auth = require("../middleware/auth");
const { configurePush } = require("../services/push");

const router = express.Router();

router.get("/public-key", (req, res) => {
    if (!configurePush()) {
        return res.status(503).json({
            success: false,
            message: "Push bildirimi yapılandırılmamış."
        });
    }

    res.json({
        success: true,
        publicKey: process.env.VAPID_PUBLIC_KEY
    });
});

router.use(auth);

router.post("/subscribe", async (req, res) => {
    try {
        const subscription = req.body.subscription;

        if (
            !subscription ||
            typeof subscription.endpoint !== "string" ||
            !subscription.keys?.p256dh ||
            !subscription.keys?.auth
        ) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz bildirim aboneliği."
            });
        }

        await pool.query(`
            INSERT INTO push_subscriptions
                (user_id, endpoint, subscription, updated_at)
            VALUES ($1, $2, $3::jsonb, NOW())
            ON CONFLICT (endpoint)
            DO UPDATE SET
                user_id = EXCLUDED.user_id,
                subscription = EXCLUDED.subscription,
                updated_at = NOW()
        `, [
            req.user.id,
            subscription.endpoint,
            JSON.stringify(subscription)
        ]);

        res.json({ success: true });
    } catch (error) {
        console.error("Push abonelik hatası:", error);
        res.status(500).json({
            success: false,
            message: "Bildirim aboneliği kaydedilemedi."
        });
    }
});

router.post("/unsubscribe", async (req, res) => {
    try {
        const endpoint = req.body.endpoint;

        if (typeof endpoint !== "string" || !endpoint) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz abonelik adresi."
            });
        }

        await pool.query(
            "DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2",
            [req.user.id, endpoint]
        );

        res.json({ success: true });
    } catch (error) {
        console.error("Push abonelik silme hatası:", error);
        res.status(500).json({
            success: false,
            message: "Bildirim aboneliği silinemedi."
        });
    }
});

module.exports = router;