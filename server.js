require("dotenv").config();
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(
  cors({
    origin: process.env.FRONTEND_URL || "*",
  })
);
app.use(express.json());

// PostgreSQL connection (Neon / Supabase compatible)
if (!process.env.DATABASE_URL) {
  console.error("ERROR: DATABASE_URL environment variable is not set.");
  process.exit(1);
}

const isLocalDb =
  process.env.DATABASE_URL.includes("localhost") ||
  process.env.DATABASE_URL.includes("127.0.0.1");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocalDb ? false : { rejectUnauthorized: false },
});

// Auto-create tables on startup
async function initDb() {
  const createTableQuery = `
    CREATE TABLE IF NOT EXISTS gear (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      category VARCHAR(50) NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'Checked Out', 'Needs Repair')),
      checked_out_by VARCHAR(255) DEFAULT '',
      condition_notes TEXT DEFAULT '',
      tent_type VARCHAR(50) DEFAULT '',
      tent_capacity INTEGER,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE gear ADD COLUMN IF NOT EXISTS tent_type VARCHAR(50) DEFAULT '';
    ALTER TABLE gear ADD COLUMN IF NOT EXISTS tent_capacity INTEGER;
    ALTER TABLE gear DROP CONSTRAINT IF EXISTS gear_category_check;
    ALTER TABLE gear ADD CONSTRAINT gear_category_check CHECK (category IN ('Tents', 'Stove', 'Cooking', 'First Aid', 'Tools', 'Other'));
  `;
  await pool.query(createTableQuery);
  console.log("Database initialized: 'gear' table ready.");
}

// Quartermaster Admin authentication middleware
function requireAdmin(req, res, next) {
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    return res
      .status(500)
      .json({ error: "ADMIN_PASSWORD is not configured on the server." });
  }

  const provided = req.headers["x-admin-password"] || "";
  const a = Buffer.from(provided);
  const b = Buffer.from(adminPassword);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Invalid Quartermaster password." });
  }

  next();
}

// Serve frontend at root URL
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Health check (used by Render)
app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

// Verify admin password
app.post("/api/admin/verify", requireAdmin, (req, res) => {
  res.json({ ok: true });
});

// GET all gear
app.get("/api/gear", async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM gear ORDER BY name ASC, id ASC"
    );
    res.json(rows);
  } catch (err) {
    console.error("GET /api/gear error:", err);
    res.status(500).json({ error: "Failed to load inventory." });
  }
});

// POST check out an available item
app.post("/api/gear/:id/checkout", async (req, res) => {
  const { id } = req.params;
  const checkedOutBy = (req.body.checked_out_by || "").trim();

  if (!checkedOutBy) {
    return res
      .status(400)
      .json({ error: "Please enter the Scout or Leader's name." });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE gear
       SET status = 'Checked Out',
           checked_out_by = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND status = 'Available'
       RETURNING *`,
      [checkedOutBy, id]
    );

    if (rows.length === 0) {
      const check = await pool.query("SELECT status FROM gear WHERE id = $1", [
        id,
      ]);
      if (check.rows.length === 0) {
        return res.status(404).json({ error: "Gear item not found." });
      }
      return res
        .status(409)
        .json({ error: "This item is not currently available for checkout." });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error("POST /api/gear/:id/checkout error:", err);
    res.status(500).json({ error: "Failed to check out item." });
  }
});

// POST return an item and update condition
app.post("/api/gear/:id/return", async (req, res) => {
  const { id } = req.params;
  const needsRepair = Boolean(req.body.needs_repair);
  const conditionNotes = (req.body.condition_notes || "").trim();
  const nextStatus = needsRepair ? "Needs Repair" : "Available";

  try {
    const { rows } = await pool.query(
      `UPDATE gear
       SET status = $1,
           checked_out_by = '',
           condition_notes = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3
       RETURNING *`,
      [nextStatus, conditionNotes, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Gear item not found." });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error("POST /api/gear/:id/return error:", err);
    res.status(500).json({ error: "Failed to return item." });
  }
});

function buildDefaultLabel(category, tentType, tentCapacity) {
  if (category === "Tents") {
    const parts = [];
    if (tentType) parts.push(tentType);
    if (tentCapacity) parts.push(`${tentCapacity}-Person`);
    parts.push("Tent");
    return parts.join(" ");
  }
  return category || "Gear";
}

// POST add new gear (Quartermaster Admin only)
app.post("/api/gear", requireAdmin, async (req, res) => {
  const category = req.body.category || "Other";
  const status = req.body.status || "Available";
  const checkedOutBy =
    status === "Checked Out" ? (req.body.checked_out_by || "").trim() : "";
  const conditionNotes = (req.body.condition_notes || "").trim();
  const tentType = category === "Tents" ? (req.body.tent_type || "Regular").trim() : "";
  const tentCapacity =
    category === "Tents" && req.body.tent_capacity
      ? parseInt(req.body.tent_capacity, 10)
      : null;
  const baseName =
    (req.body.name || "").trim() ||
    buildDefaultLabel(category, tentType, tentCapacity);
  const rawCount = parseInt(req.body.count, 10);
  const count = Number.isFinite(rawCount) && rawCount >= 1 ? Math.min(rawCount, 50) : 1;

  try {
    const created = [];
    for (let i = 1; i <= count; i++) {
      const itemName = count > 1 ? `${baseName} #${i}` : baseName;
      const { rows } = await pool.query(
        `INSERT INTO gear (name, category, status, checked_out_by, condition_notes, tent_type, tent_capacity)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [itemName, category, status, checkedOutBy, conditionNotes, tentType, tentCapacity]
      );
      created.push(rows[0]);
    }
    res.status(201).json(count === 1 ? created[0] : created);
  } catch (err) {
    console.error("POST /api/gear error:", err);
    res.status(500).json({ error: "Failed to add gear item." });
  }
});

// PUT edit gear details (Quartermaster Admin only)
app.put("/api/gear/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const category = req.body.category || "Other";
  const status = req.body.status || "Available";
  const checkedOutBy =
    status === "Checked Out" ? (req.body.checked_out_by || "").trim() : "";
  const conditionNotes = (req.body.condition_notes || "").trim();
  const tentType = category === "Tents" ? (req.body.tent_type || "Regular").trim() : "";
  const tentCapacity =
    category === "Tents" && req.body.tent_capacity
      ? parseInt(req.body.tent_capacity, 10)
      : null;
  const name =
    (req.body.name || "").trim() ||
    buildDefaultLabel(category, tentType, tentCapacity);

  try {
    const { rows } = await pool.query(
      `UPDATE gear
       SET name = $1,
           category = $2,
           status = $3,
           checked_out_by = $4,
           condition_notes = $5,
           tent_type = $6,
           tent_capacity = $7,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $8
       RETURNING *`,
      [name, category, status, checkedOutBy, conditionNotes, tentType, tentCapacity, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Gear item not found." });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error("PUT /api/gear/:id error:", err);
    res.status(500).json({ error: "Failed to update gear item." });
  }
});

// DELETE retired gear (Quartermaster Admin only)
app.delete("/api/gear/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      "DELETE FROM gear WHERE id = $1 RETURNING id",
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Gear item not found." });
    }
    res.json({ deleted: true, id: rows[0].id });
  } catch (err) {
    console.error("DELETE /api/gear/:id error:", err);
    res.status(500).json({ error: "Failed to delete gear item." });
  }
});

// Start server after DB initialization
initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Scout Gear Inventory API running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
  });
