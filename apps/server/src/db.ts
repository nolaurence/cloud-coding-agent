import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import mysql, {
  type Pool,
  type PoolConnection,
  type ResultSetHeader,
  type RowDataPacket,
} from "mysql2/promise";

export type DbDialect = "mysql" | "sqlite";

type DbValue = string | number | bigint | boolean | Date | null | Buffer | Uint8Array;

type ParsedDatabaseUrl =
  | { dialect: "mysql"; connectionString: string }
  | { dialect: "sqlite"; filename: string };

export interface UpsertSpec {
  table:
    | "settings"
    | "projects"
    | "thread_events"
    | "thread_runtime_state"
    | "html_renders"
    | "threads"
    | "users"
    | "registration_settings"
    | "thread_shares"
    | "bot_conversations"
    | "bot_messages"
    | "bot_cron_jobs";
  values: Record<string, DbValue>;
  conflictColumns: string[];
  updateColumns?: string[];
}

const MYSQL_CREATE_TABLES = [
  `CREATE TABLE IF NOT EXISTS thread_events (
    thread_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
    event_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
    sequence_number BIGINT NOT NULL,
    event_type VARCHAR(100) NOT NULL,
    occurred_at VARCHAR(40) NOT NULL,
    data JSON NOT NULL,
    PRIMARY KEY (thread_id, event_id),
    UNIQUE KEY thread_event_sequence (thread_id, sequence_number)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS settings (
    id INT NOT NULL PRIMARY KEY,
    data JSON NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS projects (
    id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    owner_id VARCHAR(191) COLLATE utf8mb4_bin NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS threads (
    id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    data JSON NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS users (
    username VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    role VARCHAR(16) NOT NULL,
    password_hash CHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    salt CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS registration_settings (
    id INT NOT NULL PRIMARY KEY,
    data JSON NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS thread_shares (
    thread_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    data JSON NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS thread_runtime_state (
    thread_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    runtime VARCHAR(16) NOT NULL,
    native_thread_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    cwd TEXT NOT NULL,
    snapshot LONGBLOB NULL,
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS html_renders (
    thread_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
    render_id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
    html LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (thread_id, render_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS bot_conversations (
    user_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    summary MEDIUMTEXT NOT NULL,
    compacted_count BIGINT NOT NULL DEFAULT 0,
    last_compacted_at BIGINT NULL,
    compacted_until_at BIGINT NULL,
    model_provider_id VARCHAR(191) NULL,
    model_id VARCHAR(191) NULL,
    persona MEDIUMTEXT NULL,
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS bot_messages (
    id VARCHAR(100) COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    user_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    role VARCHAR(16) NOT NULL,
    content MEDIUMTEXT NOT NULL,
    reasoning MEDIUMTEXT NULL,
    model_label VARCHAR(255) NULL,
    meta MEDIUMTEXT NULL,
    created_at BIGINT NOT NULL,
    KEY bot_messages_user_created (user_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS bot_cron_jobs (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS qq_bot_threads (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

const SQLITE_CREATE_TABLES = `
  CREATE TABLE IF NOT EXISTS thread_events (
    thread_id TEXT COLLATE BINARY NOT NULL,
    event_id TEXT COLLATE BINARY NOT NULL,
    sequence_number INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (thread_id, event_id),
    UNIQUE (thread_id, sequence_number)
  );
  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER NOT NULL PRIMARY KEY,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    owner_id TEXT COLLATE BINARY NULL
  );
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    username TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    role TEXT NOT NULL,
    password_hash TEXT COLLATE BINARY NOT NULL,
    salt TEXT COLLATE BINARY NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS registration_settings (
    id INTEGER NOT NULL PRIMARY KEY,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_shares (
    thread_id TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_runtime_state (
    thread_id TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    runtime TEXT NOT NULL,
    native_thread_id TEXT COLLATE BINARY NOT NULL,
    cwd TEXT NOT NULL,
    snapshot BLOB NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS html_renders (
    thread_id TEXT COLLATE BINARY NOT NULL,
    render_id TEXT COLLATE BINARY NOT NULL,
    html TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, render_id)
  );
  CREATE TABLE IF NOT EXISTS bot_conversations (
    user_id TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    summary TEXT NOT NULL DEFAULT '',
    compacted_count INTEGER NOT NULL DEFAULT 0,
    last_compacted_at INTEGER NULL,
    compacted_until_at INTEGER NULL,
    model_provider_id TEXT NULL,
    model_id TEXT NULL,
    persona TEXT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_messages (
    id TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    user_id TEXT COLLATE BINARY NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    reasoning TEXT NULL,
    model_label TEXT NULL,
    meta TEXT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_messages_user_created ON bot_messages (user_id, created_at);
  CREATE TABLE IF NOT EXISTS bot_cron_jobs (
    id TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    user_id TEXT COLLATE BINARY NOT NULL,
    name TEXT NOT NULL,
    cron_expr TEXT NOT NULL,
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at INTEGER NULL,
    last_status TEXT NULL,
    last_error TEXT NULL,
    next_run_at INTEGER NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_cron_jobs_user ON bot_cron_jobs (user_id);
  CREATE INDEX IF NOT EXISTS bot_cron_jobs_due ON bot_cron_jobs (enabled, next_run_at);
  CREATE TABLE IF NOT EXISTS qq_bot_threads (
    id TEXT COLLATE BINARY NOT NULL PRIMARY KEY,
    connector_id TEXT COLLATE BINARY NOT NULL,
    connector_name TEXT NOT NULL,
    chat_kind TEXT NOT NULL,
    peer_id TEXT COLLATE BINARY NOT NULL,
    title TEXT NOT NULL,
    owner_id TEXT COLLATE BINARY NOT NULL,
    last_sender_id TEXT NULL,
    last_message_preview TEXT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (connector_id, chat_kind, peer_id)
  );
  CREATE INDEX IF NOT EXISTS qq_bot_threads_updated ON qq_bot_threads (updated_at);
`;

let dialect: DbDialect | null = null;
let mysqlPool: Pool | null = null;
let sqliteDatabase: DatabaseSync | null = null;
let writeQueue: Promise<void> = Promise.resolve();

export type DbQuery = <Row = Record<string, unknown>>(
  text: string,
  params?: DbValue[],
) => Promise<{ rows: Row[] }>;

export function parseDatabaseUrl(connectionString: string): ParsedDatabaseUrl {
  if (connectionString.startsWith("mysql://")) {
    return { dialect: "mysql", connectionString };
  }
  // Node's built-in synchronous SQLite driver provides a file-backed embedded
  // database without requiring a separate database process or native addon.
  if (!connectionString.startsWith("sqlite:")) {
    throw new Error("DATABASE_URL 必须使用 mysql:// 或 sqlite: 连接串");
  }

  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("SQLite DATABASE_URL 格式无效");
  }
  if (parsed.host || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("SQLite DATABASE_URL 仅支持本地文件路径");
  }

  let filename: string;
  try {
    filename = decodeURIComponent(parsed.pathname);
  } catch {
    throw new Error("SQLite DATABASE_URL 路径编码无效");
  }
  if (process.platform === "win32" && /^\/[a-zA-Z]:\//.test(filename)) {
    filename = filename.slice(1);
  }
  if (!filename || filename.includes("\0")) {
    throw new Error("SQLite DATABASE_URL 缺少有效的数据库文件路径");
  }

  return {
    dialect: "sqlite",
    filename: filename === ":memory:" ? filename : path.resolve(filename),
  };
}

export function usingDatabase(): boolean {
  return dialect !== null;
}

export function databaseDialect(): DbDialect | null {
  return dialect;
}

export async function initDb(connectionString: string): Promise<void> {
  if (usingDatabase()) {
    throw new Error("database already initialized");
  }

  const parsed = parseDatabaseUrl(connectionString);
  if (parsed.dialect === "mysql") {
    await initMysql(parsed.connectionString);
  } else {
    initSqlite(parsed.filename);
  }
}

async function initMysql(connectionString: string): Promise<void> {
  const candidate = mysql.createPool({
    uri: connectionString,
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0,
  });

  try {
    await candidate.query("SELECT 1");
    for (const statement of MYSQL_CREATE_TABLES) {
      await candidate.query(statement);
    }
    const [projectColumns] = await candidate.query<RowDataPacket[]>(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'projects' AND COLUMN_NAME = 'owner_id'",
    );
    if (projectColumns.length === 0) {
      await candidate.query(
        "ALTER TABLE projects ADD COLUMN owner_id VARCHAR(191) COLLATE utf8mb4_bin NULL",
      );
    }
    const [botMessageMetaColumns] = await candidate.query<RowDataPacket[]>(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bot_messages' AND COLUMN_NAME = 'meta'",
    );
    if (botMessageMetaColumns.length === 0) {
      await candidate.query("ALTER TABLE bot_messages ADD COLUMN meta MEDIUMTEXT NULL");
    }
    const [botConvPersonaColumns] = await candidate.query<RowDataPacket[]>(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bot_conversations' AND COLUMN_NAME = 'persona'",
    );
    if (botConvPersonaColumns.length === 0) {
      await candidate.query("ALTER TABLE bot_conversations ADD COLUMN persona MEDIUMTEXT NULL");
    }
    const [botConvWatermarkColumns] = await candidate.query<RowDataPacket[]>(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bot_conversations' AND COLUMN_NAME = 'compacted_until_at'",
    );
    if (botConvWatermarkColumns.length === 0) {
      await candidate.query("ALTER TABLE bot_conversations ADD COLUMN compacted_until_at BIGINT NULL");
    }
  } catch (err) {
    await candidate.end();
    throw err;
  }

  mysqlPool = candidate;
  dialect = "mysql";
  console.log("[cca] mysql connected");
}

function initSqlite(filename: string): void {
  if (filename !== ":memory:") {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
  }

  const candidate = new DatabaseSync(filename);
  try {
    candidate.exec("PRAGMA busy_timeout = 5000;");
    candidate.exec("PRAGMA foreign_keys = ON;");
    if (filename !== ":memory:") candidate.exec("PRAGMA journal_mode = WAL;");
    candidate.exec(SQLITE_CREATE_TABLES);
    const projectColumns = candidate.prepare("PRAGMA table_info(projects)").all() as Array<{
      name: string;
    }>;
    if (!projectColumns.some((column) => column.name === "owner_id")) {
      candidate.exec("ALTER TABLE projects ADD COLUMN owner_id TEXT COLLATE BINARY NULL");
    }
    const botMessageColumns = candidate.prepare("PRAGMA table_info(bot_messages)").all() as Array<{
      name: string;
    }>;
    if (!botMessageColumns.some((column) => column.name === "meta")) {
      candidate.exec("ALTER TABLE bot_messages ADD COLUMN meta TEXT NULL");
    }
    const botConvColumns = candidate.prepare("PRAGMA table_info(bot_conversations)").all() as Array<{
      name: string;
    }>;
    if (!botConvColumns.some((column) => column.name === "persona")) {
      candidate.exec("ALTER TABLE bot_conversations ADD COLUMN persona TEXT NULL");
    }
    if (!botConvColumns.some((column) => column.name === "compacted_until_at")) {
      candidate.exec("ALTER TABLE bot_conversations ADD COLUMN compacted_until_at INTEGER NULL");
    }
  } catch (err) {
    candidate.close();
    throw err;
  }

  sqliteDatabase = candidate;
  dialect = "sqlite";
  console.log(`[cca] sqlite connected: ${filename}`);
}

async function executeMysqlQuery<Row>(
  executor: Pool | PoolConnection,
  text: string,
  params: DbValue[] = [],
): Promise<{ rows: Row[] }> {
  const [result] = await executor.execute<RowDataPacket[] | ResultSetHeader>(text, params);
  return { rows: Array.isArray(result) ? (result as unknown as Row[]) : [] };
}

function toSqliteValue(value: DbValue): SQLInputValue {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

function executeSqliteQuery<Row>(
  database: DatabaseSync,
  text: string,
  params: DbValue[] = [],
): { rows: Row[] } {
  const statement = database.prepare(text);
  const rows = statement
    .all(...params.map(toSqliteValue))
    .map((row) => ({ ...row }) as Row);
  return { rows };
}

export const query: DbQuery = async (text, params = []) => {
  if (dialect === "mysql" && mysqlPool) return executeMysqlQuery(mysqlPool, text, params);
  if (dialect === "sqlite" && sqliteDatabase) {
    return executeSqliteQuery(sqliteDatabase, text, params);
  }
  throw new Error("database not initialized");
};

export async function transaction<T>(task: (query: DbQuery) => Promise<T>): Promise<T> {
  if (dialect === "mysql" && mysqlPool) {
    const connection = await mysqlPool.getConnection();
    const transactionQuery: DbQuery = (text, params = []) =>
      executeMysqlQuery(connection, text, params);

    try {
      await connection.beginTransaction();
      const result = await task(transactionQuery);
      await connection.commit();
      return result;
    } catch (err) {
      await connection.rollback().catch((rollbackErr) => {
        console.error("[cca] db rollback failed", rollbackErr);
      });
      throw err;
    } finally {
      connection.release();
    }
  }

  if (dialect === "sqlite" && sqliteDatabase) {
    const database = sqliteDatabase;
    const transactionQuery: DbQuery = async (text, params = []) =>
      executeSqliteQuery(database, text, params);
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = await task(transactionQuery);
      database.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        database.exec("ROLLBACK");
      } catch (rollbackErr) {
        console.error("[cca] db rollback failed", rollbackErr);
      }
      throw err;
    }
  }

  throw new Error("database not initialized");
}

function quoteIdentifier(identifier: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(identifier)) {
    throw new Error(`invalid database identifier: ${identifier}`);
  }
  return dialect === "mysql" ? `\`${identifier}\`` : `"${identifier}"`;
}

export async function upsert(spec: UpsertSpec, executor: DbQuery = query): Promise<void> {
  if (!dialect) throw new Error("database not initialized");

  const columns = Object.keys(spec.values);
  if (columns.length === 0 || spec.conflictColumns.length === 0) {
    throw new Error("upsert requires values and conflict columns");
  }
  const knownColumns = new Set(columns);
  for (const column of [...spec.conflictColumns, ...(spec.updateColumns ?? [])]) {
    if (!knownColumns.has(column)) throw new Error(`upsert column is missing from values: ${column}`);
  }

  const table = quoteIdentifier(spec.table);
  const quotedColumns = columns.map(quoteIdentifier);
  const placeholders = columns.map(() => "?").join(", ");
  const updateColumns = spec.updateColumns ?? [];
  let conflictClause: string;
  if (dialect === "mysql") {
    const assignments =
      updateColumns.length > 0
        ? updateColumns.map((column) => {
            const quoted = quoteIdentifier(column);
            return `${quoted} = VALUES(${quoted})`;
          })
        : [`${quoteIdentifier(spec.conflictColumns[0]!)} = ${quoteIdentifier(spec.conflictColumns[0]!)}`];
    conflictClause = `ON DUPLICATE KEY UPDATE ${assignments.join(", ")}`;
  } else if (updateColumns.length > 0) {
    const conflictColumns = spec.conflictColumns.map(quoteIdentifier).join(", ");
    const assignments = updateColumns.map((column) => {
      const quoted = quoteIdentifier(column);
      return `${quoted} = excluded.${quoted}`;
    });
    conflictClause = `ON CONFLICT (${conflictColumns}) DO UPDATE SET ${assignments.join(", ")}`;
  } else {
    const conflictColumns = spec.conflictColumns.map(quoteIdentifier).join(", ");
    conflictClause = `ON CONFLICT (${conflictColumns}) DO NOTHING`;
  }

  await executor(
    `INSERT INTO ${table} (${quotedColumns.join(", ")}) VALUES (${placeholders}) ${conflictClause}`,
    columns.map((column) => spec.values[column]!),
  );
}

export function enqueueWrite(task: () => Promise<unknown>): void {
  writeQueue = writeQueue.then(async () => {
    try {
      await task();
    } catch (err) {
      console.error("[cca] db write failed", err);
    }
  });
}

export async function flushDbWrites(): Promise<void> {
  await writeQueue;
}

export async function closeDb(): Promise<void> {
  await flushDbWrites();

  const currentMysqlPool = mysqlPool;
  const currentSqliteDatabase = sqliteDatabase;
  mysqlPool = null;
  sqliteDatabase = null;
  dialect = null;

  await currentMysqlPool?.end();
  currentSqliteDatabase?.close();
}
