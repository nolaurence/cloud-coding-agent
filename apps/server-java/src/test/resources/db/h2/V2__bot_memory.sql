ALTER TABLE bot_conversations ADD COLUMN auto_extract TINYINT NOT NULL DEFAULT 1;
ALTER TABLE bot_conversations ADD COLUMN last_extracted_msg_at BIGINT NULL;

CREATE TABLE IF NOT EXISTS bot_memories (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  category VARCHAR(32) NOT NULL,
  scope_project_id VARCHAR(191) NULL,
  content CLOB NOT NULL,
  tags CLOB NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'explicit',
  importance INT NOT NULL DEFAULT 3,
  pinned TINYINT NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'active',
  superseded_by VARCHAR(100) NULL,
  expires_at BIGINT NULL,
  access_count BIGINT NOT NULL DEFAULT 0,
  last_accessed_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_memories_user_status_cat ON bot_memories (user_id, status, category);
CREATE INDEX IF NOT EXISTS bot_memories_user_project ON bot_memories (user_id, scope_project_id, status);
CREATE INDEX IF NOT EXISTS bot_memories_user_updated ON bot_memories (user_id, updated_at);

CREATE TABLE IF NOT EXISTS bot_memory_episodes (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  period_start BIGINT NOT NULL,
  period_end BIGINT NOT NULL,
  title VARCHAR(200) NOT NULL,
  summary CLOB NOT NULL,
  message_count INT NOT NULL DEFAULT 0,
  related_project_ids CLOB NULL,
  related_thread_ids CLOB NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_memory_episodes_user_period ON bot_memory_episodes (user_id, period_end);
