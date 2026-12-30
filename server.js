
require("dotenv").config();

const express = require("express");
const http = require("http");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const path = require("path");
const pool = require("./config/database");

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);
const io = require("./services/socket")(server);

// Socket.IO bağlantısını API rotalarına aç.
app.set("io", io);

app.use(helmet({
    contentSecurityPolicy: false
}));

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Statik dosyalar
app.use(express.static(
    path.join(__dirname, "public")
));

// API rotaları
app.use("/api/auth", require("./routes/auth"));
app.use("/api/conversations", require("./routes/conversations"));
app.use("/api/friends", require("./routes/friends"));
app.use("/api/push", require("./routes/push"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/uploads", require("./routes/uploads"));

// Sağlık kontrolü
app.get("/api/version", (req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    res.json({
        success: true,
        application: "PiaChat",
        version: require("./package.json").version
    });
});
app.get("/api/health", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT current_database() AS database,
                   current_user AS username,
                   NOW() AS server_time
        `);

        res.json({
            success: true,
            application: "PiaChat",
            database: result.rows[0]
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Veritabanı bağlantısı kurulamadı."
        });
    }
});

const PORT = Number(process.env.PORT || 3000);

server.listen(PORT, "0.0.0.0", () => {
    console.log("--------------------------------");
    console.log("PIACHAT SUNUCUSU BASLATILDI");
    console.log(`Bilgisayar: http://localhost:${PORT}`);
    console.log(`Yerel ag: http://192.168.1.3:${PORT}`);
    console.log("--------------------------------");
});

let shuttingDown = false;

async function shutdown() {
    if (shuttingDown) return;

    shuttingDown = true;

    console.log("Sunucu kapatiliyor...");

    server.close(async (error) => {
        try {
            await pool.end();

            console.log("Veritabani baglantisi kapatildi.");

            process.exit(error ? 1 : 0);
        } catch (err) {
            console.error("Kapatma hatasi:", err.message);
            process.exit(1);
        }
    });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

