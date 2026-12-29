
require("dotenv").config();

const readline = require("readline/promises");
const bcrypt = require("bcrypt");
const pool = require("../config/database");

async function main() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    try {
        console.log("\n===== PIACHAT ILK YONETICI KURULUMU =====\n");

        const username = (await rl.question("Yonetici kullanici adi: "))
            .trim();

        const fullName = (await rl.question("Yonetici adi soyadi: "))
            .trim();

        const password = process.env.ADMIN_PASSWORD;

        if (!/^[a-zA-Z0-9_.-]{3,50}$/.test(username)) {
            throw new Error("Kullanici adi 3-50 karakter olmali.");
        }

        if (!fullName || fullName.length > 150) {
            throw new Error("Ad soyad bilgisi gecersiz.");
        }

        if (
    !password ||
    !/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{8}$/.test(password)
) {
    throw new Error(
        "Sifre tam 8 karakter olmali; buyuk harf, kucuk harf, rakam ve ozel karakter icermeli."
    );
}

        const existing = await pool.query(
            "SELECT id FROM users WHERE username = $1",
            [username]
        );

        if (existing.rowCount > 0) {
            throw new Error("Bu kullanici adi zaten mevcut. Yeni hesap olusturulmadi.");
        }

        const passwordHash = await bcrypt.hash(password, 12);

        await pool.query(
            `INSERT INTO users
                (username, password_hash, full_name, role, is_active)
             VALUES ($1, $2, $3, 'admin', TRUE)`,
            [username, passwordHash, fullName]
        );

        console.log("\nYONETICI HESABI BASARIYLA OLUSTURULDU.");
        console.log("Kullanici adi:", username);
        console.log("Yetki: admin");

    } catch (error) {
        console.error("\nKURULUM HATASI:", error.message);
        process.exitCode = 1;
    } finally {
        rl.close();
        await pool.end();
    }
}

main();
