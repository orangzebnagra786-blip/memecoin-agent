const mysql = require("mysql2");

const db = mysql.createConnection({
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "memecoin_agent"
});

db.connect((err) => {
    if (err) {
        console.error("❌ Database Error:", err);
    } else {
        console.log("✅ MySQL Connected");
    }
});

module.exports = db;
