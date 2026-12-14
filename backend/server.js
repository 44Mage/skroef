require("dotenv").config();
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

app.use(express.json());

// Basic fare estimator in ZAR (R20 base + R8/km, zero per-trip cut when on active pass)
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

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "skroef-backend", zone: "Tshwane" });
});

app.get("/api/fare-quote", (req, res) => {
  const { distance_km, service_type, active_pass } = req.query;
  const hasPass = active_pass === undefined ? true : active_pass === "true";
  res.json(calculateFareZar(distance_km, service_type, hasPass));
});

const activeRides = new Map();
let rideCounter = 1;

io.on("connection", (socket) => {
  socket.on("driver:online", ({ driverId, zone = "Tshwane" }) => {
    socket.join(`zone:${zone}`);
    socket.data.driverId = driverId;
    socket.emit("driver:status", { online: true, zone });
  });

  socket.on("ride:request", (payload) => {
    const rideId = `SKR-${rideCounter++}`;
    const quote = calculateFareZar(payload.distance_km, payload.service_type, true);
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
