-- 0002_password_reset_requests.sql – admin-assisted password reset queue
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS password_reset_requests (
  id          TEXT PRIMARY KEY,
  username    TEXT NOT NULL,
  seller_id   TEXT,
  contact     TEXT,
  status      TEXT NOT NULL DEFAULT 'open',  -- open | resolved
  created_at  TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pwd_reset_status ON password_reset_requests(status);
CREATE INDEX IF NOT EXISTS idx_pwd_reset_created ON password_reset_requests(created_at);
