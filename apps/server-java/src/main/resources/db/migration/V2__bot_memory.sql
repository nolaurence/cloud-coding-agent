ALTER TABLE bot_conversations
  ADD COLUMN auto_extract TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN last_extracted_msg_at BIGINT NULL;

CREATE TABLE IF NOT EXISTS bot_memories (
  id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
  category VARCHAR(32) NOT NULL,
  scope_project_id VARCHAR(191) COLLATE utf8mb4_bin NULL,
  content MEDIUMTEXT NOT NULL,
  tags MEDIUMTEXT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'explicit',
  importance TINYINT NOT NULL DEFAULT 3,
  pinned TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'active',
  superseded_by VARCHAR(100) COLLATE utf8mb4_bin NULL,
  expires_at BIGINT NULL,
  access_count BIGINT NOT NULL DEFAULT 0,
  last_accessed_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  KEY bot_memories_user_status_cat (user_id, status, category),
  KEY bot_memories_user_project (user_id, scope_project_id, status),
  KEY bot_memories_user_updated (user_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bot_memory_episodes (
  id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
  period_start BIGINT NOT NULL,
  period_end BIGINT NOT NULL,
  title VARCHAR(200) NOT NULL,
  summary MEDIUMTEXT NOT NULL,
  message_count INT NOT NULL DEFAULT 0,
  related_project_ids MEDIUMTEXT NULL,
  related_thread_ids MEDIUMTEXT NULL,
  created_at BIGINT NOT NULL,
  KEY bot_memory_episodes_user_period (user_id, period_end)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
