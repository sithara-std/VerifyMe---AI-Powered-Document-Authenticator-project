const sql = require("mssql");
require("dotenv").config();

const config = {
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    server: process.env.DB_SERVER,
    database: process.env.DB_NAME,
    options: {
        encrypt: true,
        trustServerCertificate: false
    }
};

async function connectDB() {
    try {
        await sql.connect(config);
        console.log("Azure SQL Connected");
    } catch (err) {
        console.log("DB Connection Error:", err.message);
    }
}

module.exports = { sql, connectDB };