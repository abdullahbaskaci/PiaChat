
require("dotenv").config();

const express = require("express");
const http = require("http");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const path = require("path");
const rateLimit = require("express-rate-limit");
const pool = require("./config/database");
const ensureDatabaseSchema = require("./config/schema");
const schemaReady = ensureDatabaseSchema(pool);

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);
const io = require("./services/socket")(server);

// Socket.IO bağlantısını API rotalarına aç.
app.set("io", io);

// Güvenlik başlıkları + İçerik Güvenliği Politikası (CSP).
// Dış kaynak olarak yalnızca Google Fonts kullanılıyor; gerisi kendi sunucumuz.
// Not: upgrade-insecure-requests bilerek kapalı; aksi halde yerel http/ws kırılır.
app.use(helmet({
    contentSecurityPolicy: {
        useDefaults: true,
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net","'self'", "'unsafe-inline'"],
            // Yönetici panelindeki mevcut satır içi onclick/onerror vb. için.
            scriptSrcAttr: ["'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
            imgSrc: ["'self'", "data:", "blob:", "https:"],
            mediaSrc: ["'self'", "blob:", "https:"],
            connectSrc: ["'self'", "ws:", "wss:", "https:"],
            workerSrc: ["'self'"],
            manifestSrc: ["'self'"],
            objectSrc: ["'none'"],
            frameAncestors: ["'self'"],
            baseUri: ["'self'"],
            formAction: ["'self'"],
            upgradeInsecureRequests: null
        }
    },
    crossOriginEmbedderPolicy: false
}));

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Statik dosyalar - tarayıcı önbelleğiyle tekrar yüklemeleri hızlandır.
// HTML / sw.js / manifest her zaman tazelenir; varlıklar bir süre önbeklenir.
app.use(express.static(path.join(__dirname, "public"), {
    etag: true,
    setHeaders: (res, filePath) => {
        if (/\.html$/i.test(filePath) ||
            filePath.endsWith("sw.js") ||
            filePath.endsWith("manifest.json")) {
            res.setHeader("Cache-Control", "no-cache");
        } else if (/\.(css|js)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "public, max-age=3600");
        } else if (/\.(png|jpe?g|webp|gif|svg|ico|woff2?)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "public, max-age=604800");
        }
    }
}));

// Genel API hız sınırı (kötüye kullanıma karşı ek güvenlik katmanı).
// Giriş/kayıt uçlarının kendi sıkı sınırları ayrıca mevcut.
const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 600,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: "Çok fazla istek gönderildi. Lütfen biraz bekleyin."
    }
});
app.use("/api", apiLimiter);

// API rotaları
app.use("/api/auth", require("./routes/auth"));
app.use("/api/conversations", require("./routes/conversations"));
app.use("/api/friends", require("./routes/friends"));
app.use("/api/push", require("./routes/push"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/uploads", require("./routes/uploads"));
app.use("/api/status", require("./routes/status"));
app.use("/api/meetings", require("./routes/meetings"));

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

schemaReady.then(() => {
    server.listen(PORT, "0.0.0.0", () => {
        console.log("--------------------------------");
        console.log("PIACHAT SUNUCUSU BASLATILDI");
        console.log(`Bilgisayar: http://localhost:${PORT}`);
        console.log(`Yerel ag: http://192.168.1.3:${PORT}`);
        console.log("--------------------------------");
    });
}).catch(error => {
    console.error("Veritabani semasi hazirlanamadi; sunucu guvenli sekilde baslatilmadi:", error);
    process.exit(1);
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

