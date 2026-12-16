CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('local','git')),
  default_branch TEXT NOT NULL DEFAULT 'main',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  forge_id TEXT
);

CREATE TABLE IF NOT EXISTS keystores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  alias TEXT NOT NULL,
  file_path TEXT NOT NULL,
  store_password_enc TEXT NOT NULL,
  key_password_enc TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS env_vars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  profile TEXT,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  UNIQUE (project_id, profile, name)
);

CREATE TABLE IF NOT EXISTS builds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform TEXT NOT NULL DEFAULT 'android',
  profile TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('apk','aab')),
  branch TEXT,
  commit_sha TEXT,
  keystore_id INTEGER REFERENCES keystores(id),
  clean_cache INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('queued','running','success','failed','cancelled')),
  current_step TEXT,
  progress INTEGER NOT NULL DEFAULT 0,
  artifact_path TEXT,
  artifact_size INTEGER,
  log_path TEXT,
  error_summary TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_builds_status ON builds(status, id);
CREATE INDEX IF NOT EXISTS idx_builds_project ON builds(project_id, id);
CREATE INDEX IF NOT EXISTS idx_builds_created ON builds(created_at);
