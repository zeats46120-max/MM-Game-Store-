-- MM Game Store core PostgreSQL baseline.
-- This file mirrors the four core tables created by server.pg.js on an empty DB.
-- It is a manual baseline for disposable/new databases, not an automatic startup migration.
-- Keep the column types/nullability in sync with server.pg.js.
-- The store catalog is owner-managed and intentionally starts empty.

CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  referral_code TEXT UNIQUE,
  referred_by_customer_id INTEGER REFERENCES customers(id)
);

CREATE TABLE IF NOT EXISTS games (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS packages (
  id SERIAL PRIMARY KEY,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  price NUMERIC(14,2) NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  game_name TEXT NOT NULL,
  package_name TEXT NOT NULL,
  price NUMERIC(14,2) NOT NULL,
  player_id TEXT,
  server_id TEXT,
  contact TEXT NOT NULL DEFAULT '',
  payment TEXT,
  proof_file TEXT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'Pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
