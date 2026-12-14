-- Skroef Core Revenue & Dispatch Schema (amounts in ZAR cents: e.g. R50.00 = 5000)

CREATE TABLE IF NOT EXISTS drivers (
  id SERIAL PRIMARY KEY,
  full_name TEXT NOT NULL,
  phone TEXT UNIQUE NOT NULL,
  vehicle_reg TEXT,
  zone TEXT DEFAULT 'Tshwane',
  is_online BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS driver_passes (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  plan_type TEXT NOT NULL CHECK (plan_type IN ('daily', 'weekly')),
  amount_cents INTEGER NOT NULL,
  payment_ref TEXT,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked'))
);

CREATE TABLE IF NOT EXISTS rides (
  id SERIAL PRIMARY KEY,
  rider_phone TEXT NOT NULL,
  driver_id INTEGER REFERENCES drivers(id),
  service_type TEXT NOT NULL DEFAULT 'ride' CHECK (service_type IN ('ride', 'parcel')),
  pickup_label TEXT NOT NULL,
  dropoff_label TEXT NOT NULL,
  distance_km NUMERIC(6,2) NOT NULL DEFAULT 1.00,
  fare_cents INTEGER NOT NULL,
  platform_fee_cents INTEGER NOT NULL DEFAULT 0,
  driver_net_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'accepted', 'in_progress', 'completed', 'cancelled')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS merchant_promos (
  id SERIAL PRIMARY KEY,
  business_name TEXT NOT NULL,
  category TEXT NOT NULL,
  zone TEXT NOT NULL,
  monthly_fee_cents INTEGER NOT NULL,
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
