CREATE TABLE installs (
  install_hash TEXT PRIMARY KEY,
  first_seen_day TEXT NOT NULL,
  last_seen_day TEXT NOT NULL,
  app_version TEXT NOT NULL,
  platform TEXT NOT NULL,
  arch TEXT NOT NULL,
  node_major INTEGER NOT NULL
);

CREATE TABLE daily_active (
  day TEXT NOT NULL,
  install_hash TEXT NOT NULL,
  PRIMARY KEY (day, install_hash)
);

CREATE TABLE events (
  day TEXT NOT NULL,
  install_hash TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  ts TEXT NOT NULL,
  app_version TEXT NOT NULL,
  platform TEXT NOT NULL,
  arch TEXT NOT NULL,
  node_major INTEGER NOT NULL,
  surface TEXT NOT NULL,
  outcome TEXT,
  tool TEXT,
  command TEXT,
  error_class TEXT,
  source TEXT,
  duration_bucket TEXT,
  via TEXT
);

CREATE INDEX events_day_name_idx ON events (day, name);
CREATE INDEX events_install_day_idx ON events (install_hash, day);
