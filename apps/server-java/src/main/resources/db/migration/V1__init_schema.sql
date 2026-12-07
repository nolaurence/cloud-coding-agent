CREATE TABLE IF NOT EXISTS thread_events (
  thread_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
  event_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
  sequence_number BIGINT NOT NULL,
  event_type VARCHAR(100) NOT NULL,
  occurred_at VARCHAR(40) NOT NULL,
  data JSON NOT NULL,
  PRIMARY KEY (thread_id, event_id),
  UNIQUE KEY thread_event_sequence (thread_id, sequence_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS settings (
  id INT NOT NULL PRIMARY KEY,
  data JSON NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS projects (
  id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  owner_id VARCHAR(191) COLLATE utf8mb4_bin NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS threads (
  id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  data JSON NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  username VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  role VARCHAR(16) NOT NULL,
  password_hash CHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  salt CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS registration_settings (
  id INT NOT NULL PRIMARY KEY,
  data JSON NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS thread_shares (
  thread_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  data JSON NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS thread_runtime_state (
  thread_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  runtime VARCHAR(16) NOT NULL,
  native_thread_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
  cwd TEXT NOT NULL,
  snapshot LONGBLOB NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS html_renders (
  thread_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
  render_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
  html LONGTEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (thread_id, render_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bot_conversations (
  user_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  summary MEDIUMTEXT NOT NULL,
  compacted_count BIGINT NOT NULL DEFAULT 0,
  last_compacted_at BIGINT NULL,
  model_provider_id VARCHAR(191) NULL,
  model_id VARCHAR(191) NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bot_messages (
  id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
  role VARCHAR(16) NOT NULL,
  content MEDIUMTEXT NOT NULL,
  reasoning MEDIUMTEXT NULL,
  model_label VARCHAR(255) NULL,
  meta MEDIUMTEXT NULL,
  created_at BIGINT NOT NULL,
  KEY bot_messages_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bot_cron_jobs (
  id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
  name VARCHAR(120) NOT NULL,
  cron_expr VARCHAR(100) NOT NULL,
  prompt MEDIUMTEXT NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  last_run_at BIGINT NULL,
  last_status VARCHAR(16) NULL,
  last_error TEXT NULL,
  next_run_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  KEY bot_cron_jobs_user (user_id),
  KEY bot_cron_jobs_due (enabled, next_run_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
