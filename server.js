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
app.use(express.json({ limit: "2mb" }));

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
      status VARCHAR(50) NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'Requested', 'Checked Out', 'Needs Repair')),
      checked_out_by VARCHAR(255) DEFAULT '',
      condition_notes TEXT DEFAULT '',
      tent_type VARCHAR(50) DEFAULT '',
      tent_capacity INTEGER,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS trips (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      trip_date VARCHAR(50) DEFAULT '',
      notes TEXT DEFAULT '',
      archived BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE trips ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE;

    ALTER TABLE gear ADD COLUMN IF NOT EXISTS tent_type VARCHAR(50) DEFAULT '';
    ALTER TABLE gear ADD COLUMN IF NOT EXISTS tent_capacity INTEGER;
    ALTER TABLE gear ADD COLUMN IF NOT EXISTS trip_id INTEGER REFERENCES trips(id) ON DELETE SET NULL;
    ALTER TABLE gear ADD COLUMN IF NOT EXISTS photo_data TEXT DEFAULT '';
    ALTER TABLE gear ADD COLUMN IF NOT EXISTS purchased_by VARCHAR(255) DEFAULT '';
    ALTER TABLE gear ADD COLUMN IF NOT EXISTS purchased_at TIMESTAMP WITH TIME ZONE;
    ALTER TABLE gear DROP CONSTRAINT IF EXISTS gear_category_check;
    ALTER TABLE gear ADD CONSTRAINT gear_category_check CHECK (category IN ('Tents', 'Stove', 'Cooking', 'First Aid', 'Tools', 'Other'));
    ALTER TABLE gear DROP CONSTRAINT IF EXISTS gear_status_check;
    ALTER TABLE gear ADD CONSTRAINT gear_status_check CHECK (status IN ('Available', 'Requested', 'Checked Out', 'Needs Repair'));

    CREATE TABLE IF NOT EXISTS wishlist (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      category VARCHAR(50) NOT NULL DEFAULT 'Other',
      quantity INTEGER NOT NULL DEFAULT 1,
      priority VARCHAR(20) NOT NULL DEFAULT 'Medium' CHECK (priority IN ('Low', 'Medium', 'High')),
      notes TEXT DEFAULT '',
      requested_by VARCHAR(255) DEFAULT '',
      status VARCHAR(30) NOT NULL DEFAULT 'Requested',
      purchased_by VARCHAR(255) DEFAULT '',
      purchased_at TIMESTAMP WITH TIME ZONE,
      reimbursed_at TIMESTAMP WITH TIME ZONE,
      price NUMERIC(10, 2),
      receipt_photo TEXT DEFAULT '',
      added_to_inventory BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE wishlist ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'Requested';
    ALTER TABLE wishlist ADD COLUMN IF NOT EXISTS purchased_by VARCHAR(255) DEFAULT '';
    ALTER TABLE wishlist ADD COLUMN IF NOT EXISTS purchased_at TIMESTAMP WITH TIME ZONE;
    ALTER TABLE wishlist ADD COLUMN IF NOT EXISTS reimbursed_at TIMESTAMP WITH TIME ZONE;
    ALTER TABLE wishlist ADD COLUMN IF NOT EXISTS price NUMERIC(10, 2);
    ALTER TABLE wishlist ADD COLUMN IF NOT EXISTS receipt_photo TEXT DEFAULT '';
    ALTER TABLE wishlist ADD COLUMN IF NOT EXISTS added_to_inventory BOOLEAN DEFAULT FALSE;

    CREATE TABLE IF NOT EXISTS trip_gear_logs (
      id SERIAL PRIMARY KEY,
      trip_id INTEGER REFERENCES trips(id) ON DELETE CASCADE,
      gear_id INTEGER REFERENCES gear(id) ON DELETE SET NULL,
      gear_name VARCHAR(255) NOT NULL,
      gear_category VARCHAR(50) NOT NULL DEFAULT 'Other',
      checked_out_by VARCHAR(255) DEFAULT '',
      lent_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      returned_at TIMESTAMP WITH TIME ZONE,
      returned_damaged BOOLEAN DEFAULT FALSE,
      return_notes TEXT DEFAULT '',
      return_photo TEXT DEFAULT ''
    );

    ALTER TABLE trip_gear_logs ALTER COLUMN trip_id DROP NOT NULL;
    ALTER TABLE trip_gear_logs ADD COLUMN IF NOT EXISTS return_photo TEXT DEFAULT '';

    CREATE TABLE IF NOT EXISTS trip_leaders (
      id SERIAL PRIMARY KEY,
      trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      role VARCHAR(100) DEFAULT 'Patrol Leader',
      password_hash VARCHAR(255) NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (trip_id, name)
    );

    CREATE TABLE IF NOT EXISTS trip_gear_requests (
      id SERIAL PRIMARY KEY,
      trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      gear_id INTEGER REFERENCES gear(id) ON DELETE SET NULL,
      gear_name VARCHAR(255) NOT NULL,
      gear_category VARCHAR(50) NOT NULL DEFAULT 'Other',
      requested_by VARCHAR(255) NOT NULL,
      requested_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      notes TEXT DEFAULT '',
      status VARCHAR(30) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Lent', 'Declined')),
      handled_at TIMESTAMP WITH TIME ZONE
    );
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

function hashPassword(pwd) {
  return crypto.createHash("sha256").update(String(pwd)).digest("hex");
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
      `SELECT g.*, t.name AS trip_name
       FROM gear g
       LEFT JOIN trips t ON g.trip_id = t.id
       ORDER BY g.name ASC, g.id ASC`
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

    const item = rows[0];
    await pool.query(
      `INSERT INTO trip_gear_logs (trip_id, gear_id, gear_name, gear_category, checked_out_by)
       VALUES (NULL, $1, $2, $3, $4)`,
      [item.id, item.name, item.category, checkedOutBy]
    );

    res.json(item);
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
  const returnPhoto = typeof req.body.return_photo === "string" ? req.body.return_photo : "";
  const nextStatus = needsRepair ? "Needs Repair" : "Available";

  try {
    const existingRes = await pool.query("SELECT trip_id FROM gear WHERE id = $1", [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: "Gear item not found." });
    }

    const { rows } = await pool.query(
      `UPDATE gear
       SET status = $1,
           checked_out_by = '',
           trip_id = NULL,
           condition_notes = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3
       RETURNING *`,
      [nextStatus, conditionNotes, id]
    );

    await pool.query(
      `UPDATE trip_gear_logs
       SET returned_at = CURRENT_TIMESTAMP,
           returned_damaged = $1,
           return_notes = $2,
           return_photo = $3
       WHERE id = (
         SELECT id FROM trip_gear_logs
         WHERE gear_id = $4 AND returned_at IS NULL
         ORDER BY lent_at DESC
         LIMIT 1
       )`,
      [needsRepair, conditionNotes, returnPhoto, id]
    );

    res.json(rows[0]);
  } catch (err) {
    console.error("POST /api/gear/:id/return error:", err);
    res.status(500).json({ error: "Failed to return item." });
  }
});

// POST bulk return multiple items with individual conditions
app.post("/api/gear/return-bulk", async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (items.length === 0) {
    return res.status(400).json({ error: "No items selected to return." });
  }

  try {
    const returned = [];
    for (const entry of items) {
      const id = parseInt(entry.id, 10);
      if (!Number.isFinite(id)) continue;

      const needsRepair = Boolean(entry.needs_repair);
      const conditionNotes = (entry.condition_notes || "").trim();
      const returnPhoto = typeof entry.return_photo === "string" ? entry.return_photo : "";
      const nextStatus = needsRepair ? "Needs Repair" : "Available";

      const { rows } = await pool.query(
        `UPDATE gear
         SET status = $1,
             checked_out_by = '',
             trip_id = NULL,
             condition_notes = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3
         RETURNING *`,
        [nextStatus, conditionNotes, id]
      );

      if (rows.length > 0) {
        returned.push(rows[0]);
        await pool.query(
          `UPDATE trip_gear_logs
           SET returned_at = CURRENT_TIMESTAMP,
               returned_damaged = $1,
               return_notes = $2,
               return_photo = CASE WHEN $3 <> '' THEN $3 ELSE return_photo END
           WHERE id = (
             SELECT id FROM trip_gear_logs
             WHERE gear_id = $4 AND returned_at IS NULL
             ORDER BY lent_at DESC
             LIMIT 1
           )`,
          [needsRepair, conditionNotes, returnPhoto, id]
        );
      }
    }

    res.json({ returned_count: returned.length, items: returned });
  } catch (err) {
    console.error("POST /api/gear/return-bulk error:", err);
    res.status(500).json({ error: "Failed to return selected items." });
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
  const photoData = typeof req.body.photo_data === "string" ? req.body.photo_data : "";
  const purchasedBy = (req.body.purchased_by || "").trim();
  const purchasedAt = purchasedBy ? new Date() : null;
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
        `INSERT INTO gear (name, category, status, checked_out_by, condition_notes, tent_type, tent_capacity, photo_data, purchased_by, purchased_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [itemName, category, status, checkedOutBy, conditionNotes, tentType, tentCapacity, photoData, purchasedBy, purchasedAt]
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
  const photoData = typeof req.body.photo_data === "string" ? req.body.photo_data : null;
  const purchasedBy = (req.body.purchased_by || "").trim();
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
           photo_data = COALESCE($8, photo_data),
           purchased_by = $9,
           purchased_at = CASE WHEN $9 <> '' AND purchased_at IS NULL THEN CURRENT_TIMESTAMP ELSE purchased_at END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $10
       RETURNING *`,
      [name, category, status, checkedOutBy, conditionNotes, tentType, tentCapacity, photoData, purchasedBy, id]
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

// GET full history of a single gear item (purchase -> trips/checkouts -> returns)
app.get("/api/gear/:id/history", async (req, res) => {
  const { id } = req.params;
  try {
    const itemRes = await pool.query("SELECT * FROM gear WHERE id = $1", [id]);
    if (itemRes.rows.length === 0) {
      return res.status(404).json({ error: "Gear item not found." });
    }
    const logsRes = await pool.query(
      `SELECT l.*, t.name AS trip_name, t.trip_date
       FROM trip_gear_logs l
       LEFT JOIN trips t ON l.trip_id = t.id
       WHERE l.gear_id = $1
       ORDER BY l.lent_at ASC, l.id ASC`,
      [id]
    );
    res.json({ item: itemRes.rows[0], logs: logsRes.rows });
  } catch (err) {
    console.error("GET /api/gear/:id/history error:", err);
    res.status(500).json({ error: "Failed to load item history." });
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

// GET all wishlist items
app.get("/api/wishlist", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM wishlist
       ORDER BY CASE priority WHEN 'High' THEN 1 WHEN 'Medium' THEN 2 ELSE 3 END, id DESC`
    );
    res.json(rows);
  } catch (err) {
    console.error("GET /api/wishlist error:", err);
    res.status(500).json({ error: "Failed to load wishlist." });
  }
});

// POST add item to wishlist (open to troop members & leaders)
app.post("/api/wishlist", async (req, res) => {
  const name = (req.body.name || "").trim();
  const category = req.body.category || "Other";
  const rawQty = parseInt(req.body.quantity, 10);
  const quantity = Number.isFinite(rawQty) && rawQty >= 1 ? Math.min(rawQty, 50) : 1;
  const priority = ["Low", "Medium", "High"].includes(req.body.priority)
    ? req.body.priority
    : "Medium";
  const notes = (req.body.notes || "").trim();
  const requestedBy = (req.body.requested_by || "").trim();

  if (!name) {
    return res.status(400).json({ error: "Item name is required." });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO wishlist (name, category, quantity, priority, notes, requested_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [name, category, quantity, priority, notes, requestedBy]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error("POST /api/wishlist error:", err);
    res.status(500).json({ error: "Failed to add wishlist item." });
  }
});

// POST mark wishlist item as purchased (with purchased_by, price, receipt_photo, and optional add to inventory)
app.post("/api/wishlist/:id/purchase", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const purchasedBy = (req.body.purchased_by || "").trim();
  const receiptPhoto = typeof req.body.receipt_photo === "string" ? req.body.receipt_photo : "";
  const addToInventory = req.body.add_to_inventory !== false;
  const rawPrice = req.body.price !== undefined && req.body.price !== "" && req.body.price !== null
    ? Number(req.body.price)
    : null;
  const price = rawPrice !== null && Number.isFinite(rawPrice) && rawPrice >= 0
    ? Math.round(rawPrice * 100) / 100
    : null;

  if (!purchasedBy) {
    return res.status(400).json({ error: "Please enter who purchased this item." });
  }

  try {
    const { rows } = await pool.query("SELECT * FROM wishlist WHERE id = $1", [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: "Wishlist item not found." });
    }
    const item = rows[0];
    const count = Math.min(Math.max(item.quantity || 1, 1), 50);

    if (addToInventory && !item.added_to_inventory) {
      for (let i = 1; i <= count; i++) {
        const gearName = count > 1 ? `${item.name} #${i}` : item.name;
        await pool.query(
          `INSERT INTO gear (name, category, status, condition_notes, purchased_by, purchased_at)
           VALUES ($1, $2, 'Available', $3, $4, CURRENT_TIMESTAMP)`,
          [gearName, item.category, item.notes || "", purchasedBy]
        );
      }
    }

    const updated = await pool.query(
      `UPDATE wishlist
       SET status = 'Purchased',
           purchased_by = $1,
           purchased_at = COALESCE(purchased_at, CURRENT_TIMESTAMP),
           price = COALESCE($2, price),
           receipt_photo = CASE WHEN $3 <> '' THEN $3 ELSE receipt_photo END,
           added_to_inventory = added_to_inventory OR $4
       WHERE id = $5
       RETURNING *`,
      [purchasedBy, price, receiptPhoto, addToInventory, id]
    );

    res.json(updated.rows[0]);
  } catch (err) {
    console.error("POST /api/wishlist/:id/purchase error:", err);
    res.status(500).json({ error: "Failed to mark item as purchased." });
  }
});

// GET finance reimbursement report between dates
app.get("/api/wishlist/finance-report", async (req, res) => {
  const { start, end, status } = req.query;
  const conditions = [];
  const params = [];

  if (status === "Purchased" || status === "Reimbursed") {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  } else {
    conditions.push(`status IN ('Purchased', 'Reimbursed')`);
  }

  if (start) {
    params.push(start);
    conditions.push(`purchased_at >= $${params.length}::date`);
  }
  if (end) {
    params.push(end);
    conditions.push(`purchased_at < ($${params.length}::date + INTERVAL '1 day')`);
  }

  try {
    const { rows } = await pool.query(
      `SELECT * FROM wishlist
       WHERE ${conditions.join(" AND ")}
       ORDER BY purchased_at ASC NULLS LAST, id ASC`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error("GET /api/wishlist/finance-report error:", err);
    res.status(500).json({ error: "Failed to generate finance report." });
  }
});

// POST mark wishlist item as reimbursed (Quartermaster Admin only)
app.post("/api/wishlist/:id/reimburse", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const receiptPhoto = typeof req.body.receipt_photo === "string" ? req.body.receipt_photo : "";

  try {
    const { rows } = await pool.query(
      `UPDATE wishlist
       SET status = 'Reimbursed',
           reimbursed_at = CURRENT_TIMESTAMP,
           receipt_photo = CASE WHEN $1 <> '' THEN $1 ELSE receipt_photo END
       WHERE id = $2
       RETURNING *`,
      [receiptPhoto, id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Wishlist item not found." });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error("POST /api/wishlist/:id/reimburse error:", err);
    res.status(500).json({ error: "Failed to mark item as reimbursed." });
  }
});

// DELETE wishlist item (Quartermaster Admin only)
app.delete("/api/wishlist/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      "DELETE FROM wishlist WHERE id = $1 RETURNING id",
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Wishlist item not found." });
    }
    res.json({ deleted: true, id: rows[0].id });
  } catch (err) {
    console.error("DELETE /api/wishlist/:id error:", err);
    res.status(500).json({ error: "Failed to delete wishlist item." });
  }
});

// GET all trips
app.get("/api/trips", async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM trips ORDER BY archived ASC, id DESC"
    );
    res.json(rows);
  } catch (err) {
    console.error("GET /api/trips error:", err);
    res.status(500).json({ error: "Failed to load trips." });
  }
});

// POST create a new trip (and optionally lend gear)
app.post("/api/trips", async (req, res) => {
  const name = (req.body.name || "").trim();
  const tripDate = (req.body.trip_date || "").trim();
  const notes = (req.body.notes || "").trim();
  const gearIds = Array.isArray(req.body.gear_ids) ? req.body.gear_ids : [];
  const checkedOutBy = (req.body.checked_out_by || "").trim() || name;

  if (!name) {
    return res.status(400).json({ error: "Trip name is required." });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO trips (name, trip_date, notes)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [name, tripDate, notes]
    );
    const trip = rows[0];

    if (gearIds.length > 0) {
      const lentRes = await pool.query(
        `UPDATE gear
         SET status = 'Checked Out',
             checked_out_by = $1,
             trip_id = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ANY($3::int[]) AND status = 'Available'
         RETURNING id, name, category`,
        [checkedOutBy, trip.id, gearIds]
      );

      for (const g of lentRes.rows) {
        await pool.query(
          `INSERT INTO trip_gear_logs (trip_id, gear_id, gear_name, gear_category, checked_out_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [trip.id, g.id, g.name, g.category, checkedOutBy]
        );
      }
    }

    res.status(201).json(trip);
  } catch (err) {
    console.error("POST /api/trips error:", err);
    res.status(500).json({ error: "Failed to create trip." });
  }
});

// POST lend available gear to an existing trip
app.post("/api/trips/:id/lend", async (req, res) => {
  const { id } = req.params;
  const gearIds = Array.isArray(req.body.gear_ids) ? req.body.gear_ids : [];
  const checkedOutByInput = (req.body.checked_out_by || "").trim();

  if (gearIds.length === 0) {
    return res.status(400).json({ error: "Select at least one available gear item." });
  }

  try {
    const tripRes = await pool.query("SELECT * FROM trips WHERE id = $1", [id]);
    if (tripRes.rows.length === 0) {
      return res.status(404).json({ error: "Trip not found." });
    }
    const trip = tripRes.rows[0];
    const checkedOutBy = checkedOutByInput || trip.name;

    const { rows } = await pool.query(
      `UPDATE gear
       SET status = 'Checked Out',
           checked_out_by = $1,
           trip_id = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ANY($3::int[]) AND status = 'Available'
       RETURNING *`,
      [checkedOutBy, trip.id, gearIds]
    );

    for (const g of rows) {
      await pool.query(
        `INSERT INTO trip_gear_logs (trip_id, gear_id, gear_name, gear_category, checked_out_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [trip.id, g.id, g.name, g.category, checkedOutBy]
      );
    }

    res.json({ trip, lent_count: rows.length, items: rows });
  } catch (err) {
    console.error("POST /api/trips/:id/lend error:", err);
    res.status(500).json({ error: "Failed to lend gear to trip." });
  }
});

// GET trip report (lent, returned, and damaged items)
app.get("/api/trips/:id/report", async (req, res) => {
  const { id } = req.params;
  try {
    const tripRes = await pool.query("SELECT * FROM trips WHERE id = $1", [id]);
    if (tripRes.rows.length === 0) {
      return res.status(404).json({ error: "Trip not found." });
    }
    const logsRes = await pool.query(
      `SELECT * FROM trip_gear_logs
       WHERE trip_id = $1
       ORDER BY lent_at ASC, id ASC`,
      [id]
    );
    res.json({ trip: tripRes.rows[0], logs: logsRes.rows });
  } catch (err) {
    console.error("GET /api/trips/:id/report error:", err);
    res.status(500).json({ error: "Failed to generate trip report." });
  }
});

// POST archive a trip (Quartermaster Admin only)
app.post("/api/trips/:id/archive", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      "UPDATE trips SET archived = TRUE WHERE id = $1 RETURNING *",
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Trip not found." });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error("POST /api/trips/:id/archive error:", err);
    res.status(500).json({ error: "Failed to archive trip." });
  }
});

// POST unarchive a trip (Quartermaster Admin only)
app.post("/api/trips/:id/unarchive", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      "UPDATE trips SET archived = FALSE WHERE id = $1 RETURNING *",
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Trip not found." });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error("POST /api/trips/:id/unarchive error:", err);
    res.status(500).json({ error: "Failed to unarchive trip." });
  }
});

// DELETE a trip (Quartermaster Admin only)
app.delete("/api/trips/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      "DELETE FROM trips WHERE id = $1 RETURNING id",
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Trip not found." });
    }
    res.json({ deleted: true, id: rows[0].id });
  } catch (err) {
    console.error("DELETE /api/trips/:id error:", err);
    res.status(500).json({ error: "Failed to delete trip." });
  }
});

// --- Trip Authorized Leaders & Gear Requests ---

// GET authorized leaders for a trip (Quartermaster Admin only)
app.get("/api/trips/:id/leaders", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      "SELECT id, trip_id, name, role, created_at FROM trip_leaders WHERE trip_id = $1 ORDER BY name ASC",
      [id]
    );
    res.json(rows);
  } catch (err) {
    console.error("GET /api/trips/:id/leaders error:", err);
    res.status(500).json({ error: "Failed to load trip leaders." });
  }
});

// POST add an authorized leader for a trip (Quartermaster Admin only)
app.post("/api/trips/:id/leaders", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const name = (req.body.name || "").trim();
  const role = (req.body.role || "Patrol Leader").trim();
  const password = String(req.body.password || "");

  if (!name || !password) {
    return res.status(400).json({ error: "Leader name and password are required." });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO trip_leaders (trip_id, name, role, password_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (trip_id, name)
       DO UPDATE SET role = EXCLUDED.role, password_hash = EXCLUDED.password_hash
       RETURNING id, trip_id, name, role, created_at`,
      [id, name, role, hashPassword(password)]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error("POST /api/trips/:id/leaders error:", err);
    res.status(500).json({ error: "Failed to save trip leader." });
  }
});

// DELETE an authorized leader (Quartermaster Admin only)
app.delete("/api/trips/:tripId/leaders/:leaderId", requireAdmin, async (req, res) => {
  const { tripId, leaderId } = req.params;
  try {
    const { rows } = await pool.query(
      "DELETE FROM trip_leaders WHERE id = $1 AND trip_id = $2 RETURNING id",
      [leaderId, tripId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Leader not found." });
    }
    res.json({ deleted: true });
  } catch (err) {
    console.error("DELETE /api/trips/:tripId/leaders/:leaderId error:", err);
    res.status(500).json({ error: "Failed to remove leader." });
  }
});

// POST leader login for a specific trip
app.post("/api/leader/login", async (req, res) => {
  const tripId = parseInt(req.body.trip_id, 10);
  const name = (req.body.name || "").trim();
  const password = String(req.body.password || "");

  if (!tripId || !name || !password) {
    return res.status(400).json({ error: "Trip, name, and password are required." });
  }

  try {
    const { rows } = await pool.query(
      `SELECT l.id, l.trip_id, l.name, l.role, l.password_hash, t.name AS trip_name
       FROM trip_leaders l
       JOIN trips t ON l.trip_id = t.id
       WHERE l.trip_id = $1 AND LOWER(l.name) = LOWER($2)`,
      [tripId, name]
    );

    if (rows.length === 0 || rows[0].password_hash !== hashPassword(password)) {
      return res.status(401).json({ error: "Invalid leader name or password for this trip." });
    }

    const leader = rows[0];
    res.json({
      ok: true,
      leader: {
        id: leader.id,
        trip_id: leader.trip_id,
        trip_name: leader.trip_name,
        name: leader.name,
        role: leader.role,
      },
    });
  } catch (err) {
    console.error("POST /api/leader/login error:", err);
    res.status(500).json({ error: "Leader login failed." });
  }
});

// GET all gear requests (optionally filtered by trip_id)
app.get("/api/requests", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.*, t.name AS trip_name
       FROM trip_gear_requests r
       JOIN trips t ON r.trip_id = t.id
       ORDER BY CASE r.status WHEN 'Pending' THEN 1 WHEN 'Lent' THEN 2 ELSE 3 END, r.requested_at DESC`
    );
    res.json(rows);
  } catch (err) {
    console.error("GET /api/requests error:", err);
    res.status(500).json({ error: "Failed to load gear requests." });
  }
});

// POST leader places gear request for their authorized trip
app.post("/api/trips/:id/requests", async (req, res) => {
  const tripId = parseInt(req.params.id, 10);
  const leaderName = (req.headers["x-leader-name"] || req.body.leader_name || "").trim();
  const leaderPassword = String(req.headers["x-leader-password"] || req.body.leader_password || "");
  const gearIds = Array.isArray(req.body.gear_ids) ? req.body.gear_ids : [];
  const notes = (req.body.notes || "").trim();

  if (!leaderName || !leaderPassword) {
    return res.status(401).json({ error: "Leader authentication required." });
  }
  if (gearIds.length === 0) {
    return res.status(400).json({ error: "Select at least one available gear item to request." });
  }

  try {
    const leaderRes = await pool.query(
      `SELECT id, name, password_hash FROM trip_leaders
       WHERE trip_id = $1 AND LOWER(name) = LOWER($2)`,
      [tripId, leaderName]
    );
    if (leaderRes.rows.length === 0 || leaderRes.rows[0].password_hash !== hashPassword(leaderPassword)) {
      return res.status(401).json({ error: "Unauthorized for this trip." });
    }
    const verifiedName = leaderRes.rows[0].name;

    const checkRes = await pool.query(
      `SELECT g.id, g.name, g.status, g.checked_out_by, t.name AS trip_name
       FROM gear g
       LEFT JOIN trips t ON g.trip_id = t.id
       WHERE g.id = ANY($1::int[])`,
      [gearIds]
    );
    const unavailable = checkRes.rows.filter(g => g.status !== "Available");
    if (unavailable.length > 0) {
      const details = unavailable
        .map(g =>
          g.status === "Requested"
            ? `${g.name} (already requested by ${g.checked_out_by || "another leader"}${g.trip_name ? ` for ${g.trip_name}` : ""})`
            : `${g.name} (${g.status})`
        )
        .join(", ");
      return res.status(409).json({
        error: `Cannot request unavailable gear: ${details}`,
      });
    }

    const gearRes = await pool.query(
      `UPDATE gear
       SET status = 'Requested',
           checked_out_by = $1,
           trip_id = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ANY($3::int[]) AND status = 'Available'
       RETURNING id, name, category`,
      [verifiedName, tripId, gearIds]
    );

    if (gearRes.rows.length === 0) {
      return res.status(409).json({ error: "None of the selected items are currently available." });
    }

    const created = [];
    for (const g of gearRes.rows) {
      const ins = await pool.query(
        `INSERT INTO trip_gear_requests (trip_id, gear_id, gear_name, gear_category, requested_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [tripId, g.id, g.name, g.category, verifiedName, notes]
      );
      created.push(ins.rows[0]);
    }

    res.status(201).json(created);
  } catch (err) {
    console.error("POST /api/trips/:id/requests error:", err);
    res.status(500).json({ error: "Failed to submit gear request." });
  }
});

// POST Quartermaster fulfills a pending request (hands over & marks as lent)
app.post("/api/requests/:id/fulfill", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const reqRes = await pool.query("SELECT * FROM trip_gear_requests WHERE id = $1", [id]);
    if (reqRes.rows.length === 0) {
      return res.status(404).json({ error: "Request not found." });
    }
    const requestRow = reqRes.rows[0];
    if (requestRow.status !== "Pending") {
      return res.status(409).json({ error: `Request is already ${requestRow.status}.` });
    }

    const gearUpdate = await pool.query(
      `UPDATE gear
       SET status = 'Checked Out',
           checked_out_by = $1,
           trip_id = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND status IN ('Available', 'Requested')
       RETURNING *`,
      [requestRow.requested_by, requestRow.trip_id, requestRow.gear_id]
    );

    if (gearUpdate.rows.length === 0) {
      return res.status(409).json({ error: "This gear item is no longer available." });
    }

    await pool.query(
      `INSERT INTO trip_gear_logs (trip_id, gear_id, gear_name, gear_category, checked_out_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [requestRow.trip_id, requestRow.gear_id, requestRow.gear_name, requestRow.gear_category, requestRow.requested_by]
    );

    const updatedReq = await pool.query(
      `UPDATE trip_gear_requests
       SET status = 'Lent', handled_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING *`,
      [id]
    );

    res.json({ request: updatedReq.rows[0], gear: gearUpdate.rows[0] });
  } catch (err) {
    console.error("POST /api/requests/:id/fulfill error:", err);
    res.status(500).json({ error: "Failed to fulfill gear request." });
  }
});

// POST Quartermaster declines a pending request
app.post("/api/requests/:id/decline", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      `UPDATE trip_gear_requests
       SET status = 'Declined', handled_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'Pending'
       RETURNING *`,
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Pending request not found." });
    }
    if (rows[0].gear_id) {
      await pool.query(
        `UPDATE gear
         SET status = 'Available',
             checked_out_by = '',
             trip_id = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'Requested'`,
        [rows[0].gear_id]
      );
    }
    res.json(rows[0]);
  } catch (err) {
    console.error("POST /api/requests/:id/decline error:", err);
    res.status(500).json({ error: "Failed to decline request." });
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
