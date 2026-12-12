-- Optional free-text note on password reset requests
PRAGMA foreign_keys = ON;

ALTER TABLE password_reset_requests ADD COLUMN message TEXT;
