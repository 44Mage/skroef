require("dotenv").config();
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const { pool, testDbConnection } = require("./db");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

app.use(express.json());

const PASS_PRICES_CENTS = {
  daily: 5000,
  weekly: 25000
};

const PASS_DURATION_DAYS = {
  daily: 1,
  weekly: 7
};

const DEFAULT_CUT_RATE = Number(process.env.PLATFORM_CUT_RATE || 0.10);

function calculateFareZar(distanceKm = 1, serviceType = "ride", opts = {}) {
  const km = Math.max(0.5, Number(distanceKm) || 1);
  const base = serviceType === "parcel" ? 25 : 20;
  const perKm = serviceType === "parcel" ? 9 : 8;
  const totalZar = Math.round(base + km * perKm);

  const billingMode = opts.billingMode || "pass";
  const hasActivePass = Boolean(opts.hasActivePass);
  const cutRate = Number.isFinite(opts.cutRate) ? opts.cutRate : DEFAULT_CUT_RATE;

  const chargesPercentage = billingMode === "percentage" || !hasActivePass;
  const platformCutZar = chargesPercentage ? Math.round(totalZar * cutRate) : 0;

  return {
    currency: "ZAR",
    distance_km: km,
    service_type: serviceType,
    billing_mode: billingMode,
    has_active_pass: hasActivePass,
    cut_rate: chargesPercentage ? cutRate : 0,
    fare_zar: totalZar,
    platform_cut_zar: platformCutZar,
    driver_net_zar: totalZar - platformCutZar
  };
}

async function driverHasActivePass(driverId) {
  if (!driverId) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM driver_passes
     WHERE driver_id = $1
       AND status = 'active'
       AND starts_at <= NOW()
       AND expires_at > NOW()
     LIMIT 1`,
    [driverId]
  );
  return rows.length > 0;
}

async function getDriverBillingContext(driverId) {
  if (!driverId) {
    return { billingMode: "pass", hasActivePass: false };
  }
  const { rows } = await pool.query(
    "SELECT id, billing_mode FROM drivers WHERE id = $1",
    [driverId]
  );
  if (rows.length === 0) {
    return { billingMode: "pass", hasActivePass: false };
  }
  const activePass = await driverHasActivePass(driverId);
  return {
    billingMode: rows[0].billing_mode || "pass",
    hasActivePass: activePass
  };
}

app.get("/health", async (_req, res) => {
  try {
    const db = await testDbConnection();
    res.json({
      ok: true,
      service: "skroef-backend",
      zone: "Tshwane",
      default_cut_rate: DEFAULT_CUT_RATE,
      db
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/fare-quote", (req, res) => {
  const { distance_km, service_type, billing_mode, active_pass, cut_rate } = req.query;
  const hasPass = active_pass === undefined ? false : active_pass === "true";
  const parsedCut = cut_rate !== undefined ? Number(cut_rate) : DEFAULT_CUT_RATE;
  res.json(
    calculateFareZar(distance_km, service_type, {
      billingMode: billing_mode || "pass",
      hasActivePass: hasPass,
      cutRate: parsedCut
    })
  );
});

app.post("/api/drivers", async (req, res) => {
  try {
    const {
      full_name,
      phone,
      vehicle_reg,
      zone = "Tshwane",
      billing_mode = "pass"
    } = req.body;

    if (!full_name || !phone) {
      return res.status(400).json({ error: "full_name and phone are required" });
    }
    if (!["pass", "percentage"].includes(billing_mode)) {
      return res.status(400).json({ error: "billing_mode must be 'pass' or 'percentage'" });
    }

    const { rows } = await pool.query(
      `INSERT INTO drivers (full_name, phone, vehicle_reg, zone, billing_mode)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (phone) DO UPDATE
         SET full_name = EXCLUDED.full_name,
             vehicle_reg = COALESCE(EXCLUDED.vehicle_reg, drivers.vehicle_reg),
             zone = COALESCE(EXCLUDED.zone, drivers.zone),
             billing_mode = COALESCE(EXCLUDED.billing_mode, drivers.billing_mode)
       RETURNING *`,
      [full_name, phone, vehicle_reg || null, zone, billing_mode]
    );

    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/drivers/:id/billing-mode", async (req, res) => {
  try {
    const driverId = Number(req.params.id);
    const { billing_mode } = req.body || {};

    if (!["pass", "percentage"].includes(billing_mode)) {
      return res.status(400).json({ error: "billing_mode must be 'pass' or 'percentage'" });
    }

    const { rows } = await pool.query(
      `UPDATE drivers
       SET billing_mode = $1
       WHERE id = $2
       RETURNING *`,
      [billing_mode, driverId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Driver not found" });
    }

    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/drivers/:id/passes", async (req, res) => {
  try {
    const driverId = Number(req.params.id);
    const { plan_type = "daily", payment_ref = null } = req.body;

    if (!PASS_PRICES_CENTS[plan_type]) {
      return res.status(400).json({ error: "plan_type must be 'daily' or 'weekly'" });
    }

    const driverCheck = await pool.query("SELECT id FROM drivers WHERE id = $1", [driverId]);
    if (driverCheck.rows.length === 0) {
      return res.status(404).json({ error: "Driver not found" });
    }

    const amountCents = PASS_PRICES_CENTS[plan_type];
    const days = PASS_DURATION_DAYS[plan_type];

    const { rows } = await pool.query(
      `INSERT INTO driver_passes (driver_id, plan_type, amount_cents, payment_ref, starts_at, expires_at, status)
       VALUES ($1, $2, $3, $4, NOW(), NOW() + ($5 || ' days')::interval, 'active')
       RETURNING *`,
      [driverId, plan_type, amountCents, payment_ref, days]
    );

    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/rides", async (req, res) => {
  try {
    const {
      rider_phone,
      driver_id = null,
      service_type = "ride",
      pickup_label,
      dropoff_label,
      distance_km = 1
    } = req.body;

    if (!rider_phone || !pickup_label || !dropoff_label) {
      return res.status(400).json({ error: "rider_phone, pickup_label, and dropoff_label are required" });
    }

    const ctx = await getDriverBillingContext(driver_id ? Number(driver_id) : null);
    const quote = calculateFareZar(distance_km, service_type, ctx);
    const fareCents = quote.fare_zar * 100;
    const platformFeeCents = quote.platform_cut_zar * 100;
    const driverNetCents = quote.driver_net_zar * 100;

    const { rows } = await pool.query(
      `INSERT INTO rides (
         rider_phone, driver_id, service_type, pickup_label, dropoff_label,
         distance_km, fare_cents, platform_fee_cents, driver_net_cents, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'requested')
       RETURNING *`,
      [
        rider_phone,
        driver_id,
        service_type,
        pickup_label,
        dropoff_label,
        quote.distance_km,
        fareCents,
        platformFeeCents,
        driverNetCents
      ]
    );

    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/rides/:id/complete", async (req, res) => {
  try {
    const rideId = Number(req.params.id);
    const { driver_id } = req.body || {};

    const existing = await pool.query("SELECT * FROM rides WHERE id = $1", [rideId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "Ride not found" });
    }

    const ride = existing.rows[0];
    const assignedDriverId = driver_id || ride.driver_id;
    const ctx = await getDriverBillingContext(assignedDriverId ? Number(assignedDriverId) : null);
    const fareZar = Math.round(Number(ride.fare_cents) / 100);
    const chargesPercentage = ctx.billingMode === "percentage" || !ctx.hasActivePass;
    const platformCutZar = chargesPercentage ? Math.round(fareZar * DEFAULT_CUT_RATE) : 0;
    const platformFeeCents = platformCutZar * 100;
    const driverNetCents = Number(ride.fare_cents) - platformFeeCents;

    const { rows } = await pool.query(
      `UPDATE rides
       SET driver_id = $1,
           platform_fee_cents = $2,
           driver_net_cents = $3,
           status = 'completed',
           completed_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [assignedDriverId, platformFeeCents, driverNetCents, rideId]
    );

    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const activeRides = new Map();
let rideCounter = 1;

io.on("connection", (socket) => {
  socket.on("driver:online", ({ driverId, zone = "Tshwane" }) => {
    socket.join(`zone:${zone}`);
    socket.data.driverId = driverId;
    socket.emit("driver:status", { online: true, zone });
  });

  socket.on("ride:request", async (payload) => {
    const rideId = `SKR-${rideCounter++}`;
    const ctx = await getDriverBillingContext(payload.driver_id ? Number(payload.driver_id) : null);
    const quote = calculateFareZar(payload.distance_km, payload.service_type, ctx);
    const ride = {
      id: rideId,
      riderPhone: payload.rider_phone || "unknown",
      pickup: payload.pickup || "Pickup",
      dropoff: payload.dropoff || "Dropoff",
      zone: payload.zone || "Tshwane",
      quote,
      status: "requested",
      createdAt: new Date().toISOString()
    };
    activeRides.set(rideId, ride);
    io.to(`zone:${ride.zone}`).emit("ride:new", ride);
    socket.emit("ride:requested", ride);
  });

  socket.on("ride:accept", ({ rideId, driverId }) => {
    const ride = activeRides.get(rideId);
    if (!ride) return socket.emit("ride:error", { error: "Ride not found" });
    if (ride.status !== "requested") return socket.emit("ride:error", { error: "Ride already taken" });

    ride.status = "accepted";
    ride.driverId = driverId || socket.data.driverId || "driver-1";
    io.to(`zone:${ride.zone}`).emit("ride:matched", ride);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Skroef backend listening on http://localhost:${PORT}`);
});
