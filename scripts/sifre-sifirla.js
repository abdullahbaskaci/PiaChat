
require("dotenv").config();

const bcrypt = require("bcrypt");
const pool = require("../config/database");

async function main() {
    try {
        const password = process.env.ADMIN_PASSWORD;

        if (!password || password.length < 8) {
    throw new Error("Şifre en az 8 karakter olmalıdır.");
}

        const hash = await bcrypt.hash(password, 12);

        const result = await pool.query(
            `UPDATE users
             SET password_hash = $1,
                 updated_at = NOW()
             WHERE username = $2
             RETURNING username`,
            [hash, "BSKC"]
        );

        if (result.rowCount === 0) {
            throw new Error("BSKC kullanıcısı bulunamadı.");
        }

        console.log("BSKC yönetici şifresi başarıyla değiştirildi.");
    } catch (error) {
        console.error("Hata:", error.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
}

main();
