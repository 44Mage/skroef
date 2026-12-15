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

function calculateFareZar(distanceKm = 1, serviceType = "ride", hasActivePass = true) {
  const km = Math.max(0.5, Number(distanceKm) || 1);
  const base = serviceType === "parcel" ? 25 : 20;
  const perKm = serviceType === "parcel" ? 9 : 8;
  const totalZar = Math.round(base + km * perKm);
  const platformCutZar = hasActivePass ? 0 : Math.round(totalZar * 0.15);
  return {
    currency: "ZAR",
    distance_km: km,
    service_type: serviceType,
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

app.get("/health", async (_req, res) => {
  try {
    const db = await testDbConnection();
    res.json({ ok: true, service: "skroef-backend", zone: "Tshwane", db });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/fare-quote", (req, res) => {
  const { distance_km, service_type, active_pass } = req.query;
  const hasPass = active_pass === undefined ? true : active_pass === "true";
  res.json(calculateFareZar(distance_km, service_type, hasPass));
});

app.post("/api/drivers", async (req, res) => {
  try {
    const { full_name, phone, vehicle_reg, zone = "Tshwane" } = req.body;
    if (!full_name || !phone) {
      return res.status(400).json({ error: "full_name and phone are required" });
    }

    const { rows } = await pool.query(
      `INSERT INTO drivers (full_name, phone, vehicle_reg, zone)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (phone) DO UPDATE
         SET full_name = EXCLUDED.full_name,
             vehicle_reg = COALESCE(EXCLUDED.vehicle_reg, drivers.vehicle_reg),
             zone = COALESCE(EXCLUDED.zone, drivers.zone)
       RETURNING *`,
      [full_name, phone, vehicle_reg || null, zone]
    );

    res.status(201).json(rows[0]);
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

    const activePass = driver_id ? await driverHasActivePass(Number(driver_id)) : true;
    const quote = calculateFareZar(distance_km, service_type, activePass);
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
    const activePass = assignedDriverId ? await driverHasActivePass(Number(assignedDriverId)) : true;
    const fareZar = Math.round(Number(ride.fare_cents) / 100);
    const platformCutZar = activePass ? 0 : Math.round(fareZar * 0.15);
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
    const hasPass = payload.driver_id ? await driverHasActivePass(Number(payload.driver_id)) : true;
    const quote = calculateFareZar(payload.distance_km, payload.service_type, hasPass);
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
