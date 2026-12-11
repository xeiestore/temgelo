-- 0001_init.sql – Tem Gelo pure D1 schema (approved 2026-12-11)
-- Strategy A: single-row catalog_cache for free-tier survival

PRAGMA foreign_keys = ON;

CREATE TABLE sellers (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  email         TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  name          TEXT NOT NULL,
  lat           REAL,
  lng           REAL,
  neighborhood  TEXT,
  notes         TEXT,
  whatsapp      TEXT,
  phone         TEXT,
  payments      TEXT,                 -- JSON
  price         REAL,
  packages      TEXT,                 -- JSON array
  freeze        TEXT DEFAULT 'muito_congelado',
  buckets       INTEGER DEFAULT 0,
  unit          TEXT DEFAULT 'baldes',
  available     INTEGER NOT NULL DEFAULT 1,
  status        TEXT NOT NULL DEFAULT 'approved',  -- approved | banned
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX idx_sellers_status   ON sellers(status);
CREATE INDEX idx_sellers_username ON sellers(username);
CREATE INDEX idx_sellers_email    ON sellers(email) WHERE email IS NOT NULL;

CREATE TABLE sessions (
  token      TEXT PRIMARY KEY,
  seller_id  TEXT NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  exp        INTEGER NOT NULL                      -- unix ms
);

CREATE INDEX idx_sessions_seller ON sessions(seller_id);
CREATE INDEX idx_sessions_exp    ON sessions(exp);

CREATE TABLE reports (
  id          TEXT PRIMARY KEY,
  message     TEXT,
  seller_id   TEXT,
  status      TEXT NOT NULL DEFAULT 'open',         -- open | resolved
  created_at  TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX idx_reports_status ON reports(status);

CREATE TABLE ad_requests (
  id          TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,                       -- full JSON
  status      TEXT NOT NULL DEFAULT 'open',
  created_at  TEXT NOT NULL,
  updated_at  TEXT
);

CREATE TABLE site_meta (
  key   TEXT PRIMARY KEY,                          -- 'texts' | 'images'
  value TEXT NOT NULL                              -- JSON
);

-- Strategy A – single-row catalog cache (survival key)
CREATE TABLE catalog_cache (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  payload    TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
