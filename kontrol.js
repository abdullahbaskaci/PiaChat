require("dotenv").config();
const pool = require("./config/database");

pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name")
.then(result => {
    console.table(result.rows);
    console.log("TOPLAM TABLO:", result.rowCount);
})
.catch(error => {
    console.error("HATA:", error.message);
})
.finally(() => pool.end());
