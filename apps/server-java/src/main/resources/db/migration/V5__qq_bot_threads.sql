CREATE TABLE IF NOT EXISTS qq_bot_threads (
  id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  connector_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
  connector_name VARCHAR(191) NOT NULL,
  chat_kind VARCHAR(32) NOT NULL,
  peer_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
  title VARCHAR(255) NOT NULL,
  owner_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
  last_sender_id VARCHAR(191) NULL,
  last_message_preview VARCHAR(500) NULL,
  message_count BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE KEY qq_bot_threads_conn_peer (connector_id, chat_kind, peer_id),
  KEY qq_bot_threads_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
