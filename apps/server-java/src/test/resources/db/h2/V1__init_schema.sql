CREATE TABLE IF NOT EXISTS thread_events (
  thread_id VARCHAR(100) NOT NULL,
  event_id VARCHAR(100) NOT NULL,
  sequence_number BIGINT NOT NULL,
  event_type VARCHAR(100) NOT NULL,
  occurred_at VARCHAR(40) NOT NULL,
  data LONGTEXT NOT NULL,
  PRIMARY KEY (thread_id, event_id),
  CONSTRAINT thread_event_sequence UNIQUE (thread_id, sequence_number)
);

CREATE TABLE IF NOT EXISTS settings (
  id INT NOT NULL PRIMARY KEY,
  data LONGTEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  owner_id VARCHAR(191) NULL
);

CREATE TABLE IF NOT EXISTS threads (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  data LONGTEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  username VARCHAR(191) NOT NULL PRIMARY KEY,
  role VARCHAR(16) NOT NULL,
  password_hash CHAR(128) NOT NULL,
  salt CHAR(32) NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS registration_settings (
  id INT NOT NULL PRIMARY KEY,
  data LONGTEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_shares (
  thread_id VARCHAR(191) NOT NULL PRIMARY KEY,
  data LONGTEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_runtime_state (
  thread_id VARCHAR(100) NOT NULL PRIMARY KEY,
  runtime VARCHAR(16) NOT NULL,
  native_thread_id VARCHAR(191) NOT NULL,
  cwd TEXT NOT NULL,
  snapshot LONGBLOB NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS html_renders (
  thread_id VARCHAR(100) NOT NULL,
  render_id VARCHAR(100) NOT NULL,
  html LONGTEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (thread_id, render_id)
);

CREATE TABLE IF NOT EXISTS bot_conversations (
  user_id VARCHAR(191) NOT NULL PRIMARY KEY,
  summary CLOB NOT NULL,
  compacted_count BIGINT NOT NULL DEFAULT 0,
  last_compacted_at BIGINT NULL,
  model_provider_id VARCHAR(191) NULL,
  model_id VARCHAR(191) NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_messages (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  role VARCHAR(16) NOT NULL,
  content CLOB NOT NULL,
  reasoning CLOB NULL,
  model_label VARCHAR(255) NULL,
  meta CLOB NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_messages_user_created ON bot_messages (user_id, created_at);

CREATE TABLE IF NOT EXISTS bot_cron_jobs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  name VARCHAR(120) NOT NULL,
  cron_expr VARCHAR(100) NOT NULL,
  prompt CLOB NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  last_run_at BIGINT NULL,
  last_status VARCHAR(16) NULL,
  last_error TEXT NULL,
  next_run_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_cron_jobs_user ON bot_cron_jobs (user_id);
CREATE INDEX IF NOT EXISTS bot_cron_jobs_due ON bot_cron_jobs (enabled, next_run_at);
