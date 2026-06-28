const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const sql = require("mssql");
const multer = require("multer");
const { BlobServiceClient } = require("@azure/storage-blob");

dotenv.config();

const app = express();

// ======================
// MIDDLEWARE
// ======================
app.use(cors());
app.use(express.json());

// ======================
// MULTER (file upload memory)
// ======================
const upload = multer({ storage: multer.memoryStorage() });

//DOCUMENT INTELLIGNET
const { DocumentAnalysisClient, AzureKeyCredential } =
    require("@azure/ai-form-recognizer");

const aiClient = new DocumentAnalysisClient(
    process.env.DOCUMENT_INTELLIGENCE_ENDPOINT,
    new AzureKeyCredential(process.env.DOCUMENT_INTELLIGENCE_KEY)
);

// ======================
// AZURE SQL CONFIG
// ======================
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

// ======================
// AZURE BLOB STORAGE
// ======================
const blobServiceClient = BlobServiceClient.fromConnectionString(
    process.env.AZURE_STORAGE_CONNECTION_STRING
);

const containerClient = blobServiceClient.getContainerClient(
    process.env.AZURE_CONTAINER_NAME
);

// ======================
// DB CONNECTION
// ======================
let pool;

async function connectDB() {
    try {
        pool = await sql.connect(config);
        console.log("Azure SQL Connected");
    } catch (err) {
        console.log("DB Error:", err.message);
    }
}

connectDB();

// ======================
// SAFE DB ACCESS
// ======================
function getPool() {
    if (!pool) {
        throw new Error("Database not ready yet. Try again in a few seconds.");
    }
    return pool;
}

// ======================
// HOME TEST ROUTE
// ======================
app.get("/", (req, res) => {
    res.send("VerifyMe Backend Running");
});

// ======================
// TEST DB
// ======================
app.get("/test-db", async (req, res) => {
    try {
        const result = await getPool()
            .request()
            .query("SELECT 1 AS test");

        res.json(result.recordset);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ======================
// GET ALL VERIFICATIONS
// ======================
app.get("/verifications", async (req, res) => {
    try {
        const result = await getPool()
            .request()
            .query("SELECT * FROM Verifications ORDER BY id DESC");

        res.json(result.recordset);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ======================
// INSERT INTO SQL
// ======================
app.post("/verify", async (req, res) => {
    const { name, docId, status, confidence } = req.body;

    try {
        await getPool()
            .request()
            .input("name", sql.VarChar, name)
            .input("docId", sql.VarChar, docId)
            .input("status", sql.VarChar, status)
            .input("confidence", sql.Int, confidence)
            .query(`
                INSERT INTO Verifications (name, docId, status, confidence)
                VALUES (@name, @docId, @status, @confidence)
            `);

        res.json({ success: true, message: "Saved to database" });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});



// ======================
// AZURE BLOB UPLOAD API
// ======================
app.post("/upload", upload.single("file"), async (req, res) => {
    try {
        const file = req.file;

        if (!file) {
            return res.status(400).json({ error: "No file uploaded" });
        }

        const blobName = Date.now() + "-" + file.originalname;

        const blockBlobClient = containerClient.getBlockBlobClient(blobName);

        await blockBlobClient.uploadData(file.buffer, {
            blobHTTPHeaders: {
                blobContentType: file.mimetype
            }
        });

        res.json({
            success: true,
            url: blockBlobClient.url
        });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ======================
// TEMP VERIFY API (FAKE AI)
// ======================
app.post("/api/verify", async (req, res) => {
    try {
        const { blobUrl } = req.body;

        if (!blobUrl) {
            return res.status(400).json({ error: "blobUrl missing" });
        }

        // 1. OCR
        const poller = await aiClient.beginAnalyzeDocument(
            "prebuilt-read",
            blobUrl
        );

        const result = await poller.pollUntilDone();
        const text = result.content;

        console.log("OCR TEXT:", text);

        // =========================
        // 2. DETECT DOCUMENT TYPE
        // =========================
        const isNIC =
            /\b\d{9}[vVxX]|\b\d{12}\b/.test(text);

        const isUniversityID =
            /SEU|University|Student|Faculty|Course/i.test(text);

        let response;

        // =========================
        // 3. NIC PARSING
        // =========================
        if (isNIC) {
            const nicMatch = text.match(/\d{9}[vVxX]|\d{12}/);

            let nameMatch = text.match(/Name\s*[:\-]?\s*([A-Za-z.\s]+)/i);

            response = {
                type: "NIC",
                id: nicMatch ? nicMatch[0] : "NOT_FOUND",
                name: nameMatch ? nameMatch[1].trim() : "Unknown",
                date: new Date().toISOString().split("T")[0],
                confidence: nicMatch ? 92 : 40,
                status: nicMatch ? "verified" : "rejected"
            };
        }

        // =========================
        // 4. UNIVERSITY ID PARSING
        // =========================
        else if (isUniversityID) {

            const regMatch =
                text.match(/SEU\/?[A-Z]+\/?\d+\/?[A-Z]+\/?\d+/i) ||
                text.match(/[A-Z]{2,}\/[A-Z]{2,}\/\d+\/[A-Z]{2,}\/\d+/i);

            let name = "Unknown";

            // Find Name line only
            const nameMatch = text.match(/Name\s*[:\-]?\s*(.+)/i);

            if (nameMatch) {
                name = nameMatch[1]
                    .replace(/registration\s*(no|number)?\.?.*/i, "") // remove registration noise
                    .replace(/course.*/i, "")                         // remove course if stuck
                    .replace(/[^a-zA-Z.\s]/g, "")                     // remove numbers/symbols
                    .replace(/\s+/g, " ")                             // clean spaces
                    .trim();
            }
            
            let courseMatch = text.match(/Course\s*[:\-]?\s*([A-Za-z\s]+)/i);

            response = {
                type: "University ID Card",
                id: regMatch ? regMatch[0] : "NOT_FOUND",
                name: nameMatch ? nameMatch[1].trim() : "Unknown",
                course: courseMatch ? courseMatch[1].trim() : "Unknown",
                date: new Date().toISOString().split("T")[0],
                confidence: regMatch ? 95 : 50,
                status: regMatch ? "verified" : "rejected"
            };
        }

        // =========================
        // 5. UNKNOWN DOC
        // =========================
        else {
            response = {
                type: "Unknown",
                id: "NOT_FOUND",
                name: "Unknown",
                date: new Date().toISOString().split("T")[0],
                confidence: 30,
                status: "rejected"
            };
        }

        // =========================
        // 6. SAVE TO SQL (IMPORTANT FIX)
        // =========================
        await getPool()
            .request()
            .input("name", sql.VarChar, response.name)
            .input("docId", sql.VarChar, response.id)
            .input("status", sql.VarChar, response.status)
            .input("confidence", sql.Int, response.confidence)
            .query(`
                INSERT INTO Verifications (name, docId, status, confidence)
                VALUES (@name, @docId, @status, @confidence)
            `);

        return res.json(response);

    } catch (err) {
        console.error(err);
        res.status(500).json({
            error: "Verify failed",
            message: err.message
        });
    }
});


// ======================
// START SERVER
// ======================
app.listen(5000, () => {
    console.log("Server running on http://localhost:5000");
});