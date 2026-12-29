const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const pool = require("../config/database");

module.exports = async function auth(req, res, next) {
    try {
        const token = req.cookies?.piachat_session;

        if (!token) {
            return res.status(401).json({
                success: false,
                message: "Oturum açmanız gerekiyor."
            });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const tokenHash = crypto
            .createHash("sha256")
            .update(token)
            .digest("hex");

        const result = await pool.query(`
            SELECT
                u.id,
                u.username,
                u.full_name,
                u.avatar_url,
                u.role,
                u.is_active
            FROM user_sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = $1
              AND s.revoked_at IS NULL
              AND s.expires_at > NOW()
              AND u.id = $2
              AND u.is_active = TRUE
        `, [tokenHash, decoded.sub]);

        if (!result.rowCount) {
            return res.status(401).json({
                success: false,
                message: "Oturum geçersiz veya süresi dolmuş."
            });
        }

        req.user = result.rows[0];
        next();

    } catch (error) {
        return res.status(401).json({
            success: false,
            message: "Oturum doğrulanamadı."
        });
    }
};