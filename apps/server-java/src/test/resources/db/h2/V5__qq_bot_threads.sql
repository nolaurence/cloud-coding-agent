CREATE TABLE IF NOT EXISTS qq_bot_threads (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  connector_id VARCHAR(191) NOT NULL,
  connector_name VARCHAR(191) NOT NULL,
  chat_kind VARCHAR(32) NOT NULL,
  peer_id VARCHAR(191) NOT NULL,
  title VARCHAR(255) NOT NULL,
  owner_id VARCHAR(191) NOT NULL,
  last_sender_id VARCHAR(191) NULL,
  last_message_preview VARCHAR(500) NULL,
  message_count BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT qq_bot_threads_conn_peer UNIQUE (connector_id, chat_kind, peer_id)
);

CREATE INDEX IF NOT EXISTS qq_bot_threads_updated ON qq_bot_threads (updated_at);
