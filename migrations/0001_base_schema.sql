-- MM Game Store base PostgreSQL schema.
-- Safe to re-run: all DDL is idempotent and seed rows are inserted only when absent.
-- This migration intentionally creates only the four foundational application tables.
-- Feature tables are initialized by the existing start() migrations in server.pg.js.

CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  username VARCHAR(30) NOT NULL,
  email VARCHAR(254) NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  referral_code VARCHAR(32) NOT NULL,
  referred_by_customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS customers_email_unique
  ON customers (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS customers_username_unique
  ON customers (LOWER(username));
CREATE UNIQUE INDEX IF NOT EXISTS customers_referral_code_unique
  ON customers (UPPER(referral_code));
CREATE INDEX IF NOT EXISTS customers_referrer_idx
  ON customers (referred_by_customer_id);

CREATE TABLE IF NOT EXISTS games (
  id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS games_name_unique
  ON games (LOWER(name));

CREATE TABLE IF NOT EXISTS packages (
  id SERIAL PRIMARY KEY,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  title VARCHAR(120) NOT NULL,
  price BIGINT NOT NULL CHECK (price > 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS packages_game_active_idx
  ON packages (game_id, active, id);

CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  game_name TEXT NOT NULL,
  package_name TEXT NOT NULL,
  price BIGINT NOT NULL CHECK (price > 0),
  player_id TEXT NOT NULL,
  server_id TEXT,
  contact TEXT NOT NULL DEFAULT '',
  payment TEXT NOT NULL,
  proof_file TEXT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'Pending'
    CHECK (status IN ('Pending', 'Approved', 'Processing', 'Completed', 'Rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS orders_customer_created_idx
  ON orders (customer_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS orders_status_created_idx
  ON orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_created_idx
  ON orders (created_at DESC);

-- Initial catalog mirrors the legacy JSON MVP. Existing admin edits are preserved.
INSERT INTO games (name, active)
SELECT seed.name, 1
FROM (VALUES
  ('Mobile Legends: Bang Bang'),
  ('PUBG Mobile'),
  ('Magic Chess: Go Go'),
  ('Honor of Kings'),
  ('Delta Force'),
  ('Genshin Impact'),
  ('Free Fire')
) AS seed(name)
WHERE NOT EXISTS (
  SELECT 1 FROM games g WHERE LOWER(g.name)=LOWER(seed.name)
);

INSERT INTO packages (game_id, title, price, active)
SELECT g.id, seed.title, seed.price, 1
FROM (VALUES
  ('Mobile Legends: Bang Bang', '86 Diamonds', 2500::bigint),
  ('Mobile Legends: Bang Bang', '172 Diamonds', 4800::bigint),
  ('PUBG Mobile', '60 UC', 2500::bigint),
  ('PUBG Mobile', '325 UC', 12000::bigint),
  ('Magic Chess: Go Go', 'Weekly Pass', 5000::bigint),
  ('Honor of Kings', '80 Tokens', 2500::bigint),
  ('Delta Force', '60 Coins', 2500::bigint),
  ('Genshin Impact', '60 Genesis Crystals', 5500::bigint),
  ('Free Fire', '100 Diamonds', 3500::bigint)
) AS seed(game_name, title, price)
JOIN games g ON LOWER(g.name)=LOWER(seed.game_name)
WHERE NOT EXISTS (
  SELECT 1 FROM packages p
  WHERE p.game_id=g.id AND LOWER(p.title)=LOWER(seed.title)
);
