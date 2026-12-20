// Схема БД и репозиторий поверх абстрактного db = { run, get, all }.
// Core не знает, какая это СУБД: встроенный SQLite, tgcloud или тестовая заглушка.
// Внешние ключи SQLite на tgcloud отключены — целостность держим в коде.

// Единственный источник правды по схеме: из него же строятся миграции tgcloud.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  persona TEXT,
  model_profile TEXT,
  summary TEXT,
  warmth REAL,
  warmth_anchor INTEGER,
  last_warmth_deltas TEXT,
  short_streak INTEGER,
  last_user_message_at INTEGER,
  last_bot_message_at INTEGER,
  awaiting_reply INTEGER,
  pending_initiatives INTEGER,
  last_initiative_type TEXT,
  last_initiative_at INTEGER,
  muted_until INTEGER,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  kind TEXT,
  pending INTEGER,
  image TEXT,
  video TEXT,
  message_id INTEGER,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages (chat_id, id);

CREATE TABLE IF NOT EXISTS state (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  count INTEGER NOT NULL,
  UNIQUE (day, chat_id, kind)
);

CREATE TABLE IF NOT EXISTS initiative_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER,
  chat_id TEXT,
  local_time TEXT,
  local_date TEXT,
  weekday TEXT,
  hours_silence REAL,
  base REAL,
  weekday_coef REAL,
  pen_ignore REAL,
  pen_repeat REAL,
  chance REAL,
  roll REAL,
  decision TEXT,
  reason TEXT,
  type TEXT,
  mode TEXT,
  warmth REAL,
  gap_min REAL
);
CREATE INDEX IF NOT EXISTS idx_initiative_log_chat ON initiative_log (chat_id, id);
`;

// ------------------------------------------------------------------- state

export async function getState(db, key) {
  const row = await db.get('SELECT value FROM state WHERE key = ?', [key]);
  if (!row) {
    return null;
  }
  try {
    return JSON.parse(row.value);
  } catch (err) {
    return row.value;
  }
}

export async function setState(db, key, value) {
  await db.run(
    'INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, JSON.stringify(value)],
  );
}

export async function deleteState(db, key) {
  await db.run('DELETE FROM state WHERE key = ?', [key]);
}

// Ключи состояния по префиксу (например, все персоны).
export async function listStateKeysByPrefix(db, prefix) {
  const rows = await db.all('SELECT key FROM state WHERE key LIKE ?', [prefix + '%']);
  const keys = [];
  for (const row of rows) {
    if (row.key.indexOf(prefix) === 0) {
      keys.push(row.key);
    }
  }
  return keys;
}

// ------------------------------------------------------------------- chats

export async function getChat(db, chatId) {
  return db.get('SELECT * FROM chats WHERE chat_id = ?', [String(chatId)]);
}

export async function listChats(db) {
  return db.all('SELECT * FROM chats ORDER BY chat_id');
}

export async function ensureChat(db, chatId, now, defaults) {
  await db.run(
    'INSERT OR IGNORE INTO chats (chat_id, persona, model_profile, warmth, warmth_anchor, short_streak, awaiting_reply, pending_initiatives, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      String(chatId),
      defaults.persona,
      defaults.model_profile,
      defaults.warmth,
      now,
      0,
      0,
      0,
      now,
    ],
  );
  return getChat(db, chatId);
}

// Точечное обновление полей чата. Ключи приходят только из кода.
export async function updateChat(db, chatId, patch) {
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    return;
  }
  const assignments = [];
  const params = [];
  for (const key of keys) {
    assignments.push(key + ' = ?');
    const value = patch[key];
    params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
  }
  params.push(String(chatId));
  await db.run('UPDATE chats SET ' + assignments.join(', ') + ' WHERE chat_id = ?', params);
}

// ---------------------------------------------------------------- messages

export async function addMessage(db, message) {
  return db.run(
    'INSERT INTO messages (chat_id, role, content, kind, pending, image, video, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      String(message.chat_id),
      message.role,
      message.content,
      message.kind === undefined ? null : message.kind,
      message.pending ? 1 : 0,
      message.image === undefined ? null : message.image,
      message.video === undefined ? null : message.video,
      message.message_id === undefined ? null : message.message_id,
      message.created_at,
    ],
  );
}

export async function getPendingMessages(db, chatId, limit) {
  return db.all(
    'SELECT * FROM messages WHERE chat_id = ? AND pending = 1 ORDER BY id ASC LIMIT ?',
    [String(chatId), limit],
  );
}

// Чаты, у которых есть необработанные сообщения (для восстановления после рестарта).
export async function getPendingChatIds(db) {
  const rows = await db.all('SELECT DISTINCT chat_id FROM messages WHERE pending = 1 ORDER BY chat_id');
  return rows.map((row) => String(row.chat_id));
}

// Чаты с незавершённой работой LLM (второй шаг после рестарта).
export async function getPendingLlmKeys(db) {
  const rows = await db.all("SELECT key FROM state WHERE key LIKE 'pending_llm:%'");
  const chatIds = [];
  for (const row of rows) {
    chatIds.push(row.key.slice('pending_llm:'.length));
  }
  return chatIds;
}

export async function markMessagesDone(db, ids) {
  if (ids.length === 0) {
    return;
  }
  const marks = ids.map(() => '?').join(', ');
  await db.run('UPDATE messages SET pending = 0 WHERE id IN (' + marks + ')', ids);
}

// Последние сообщения для промпта (по возрастанию id), без указанных id.
export async function getRecentMessages(db, chatId, limit, excludeIds) {
  const params = [String(chatId)];
  let filter = '';
  if (excludeIds && excludeIds.length > 0) {
    filter = ' AND id NOT IN (' + excludeIds.map(() => '?').join(', ') + ')';
    for (const id of excludeIds) {
      params.push(id);
    }
  }
  params.push(limit);
  const rows = await db.all(
    'SELECT * FROM messages WHERE chat_id = ? AND pending = 0' + filter + ' ORDER BY id DESC LIMIT ?',
    params,
  );
  return rows.reverse();
}

export async function countPendingMessages(db, chatId) {
  const row = await db.get(
    'SELECT COUNT(*) AS total FROM messages WHERE chat_id = ? AND pending = 1',
    [String(chatId)],
  );
  return row ? Number(row.total) : 0;
}

export async function countMessages(db, chatId) {
  const row = await db.get('SELECT COUNT(*) AS total FROM messages WHERE chat_id = ?', [String(chatId)]);
  return row ? Number(row.total) : 0;
}

export async function getOldestMessages(db, chatId, limit) {
  return db.all('SELECT * FROM messages WHERE chat_id = ? AND pending = 0 ORDER BY id ASC LIMIT ?', [
    String(chatId),
    limit,
  ]);
}

export async function deleteMessagesByIds(db, ids) {
  if (ids.length === 0) {
    return;
  }
  await db.run('DELETE FROM messages WHERE id IN (' + ids.map(() => '?').join(', ') + ')', ids);
}

// /reset — чистим память чата и служебные хвосты.
export async function clearChat(db, chatId) {
  const id = String(chatId);
  await db.run('DELETE FROM messages WHERE chat_id = ?', [id]);
  await db.run('DELETE FROM state WHERE key = ?', ['outbox:' + id]);
  await db.run('DELETE FROM state WHERE key = ?', ['pending_llm:' + id]);
  await updateChat(db, id, {
    summary: null,
    awaiting_reply: 0,
    pending_initiatives: 0,
    short_streak: 0,
    last_warmth_deltas: null,
  });
}

// ------------------------------------------------------------------- usage

export async function bumpUsage(db, day, chatId, kind, count) {
  await db.run(
    'INSERT INTO usage (day, chat_id, kind, count) VALUES (?, ?, ?, ?) ON CONFLICT(day, chat_id, kind) DO UPDATE SET count = count + excluded.count',
    [day, String(chatId), kind, count],
  );
}

// Сколько за сегодня по виду (сумма по всем чатам).
export async function getUsage(db, day, kind) {
  const row = await db.get('SELECT COALESCE(SUM(count), 0) AS total FROM usage WHERE day = ? AND kind = ?', [
    day,
    kind,
  ]);
  return row ? Number(row.total) : 0;
}

// Всего за всё время по видам — для /status.
export async function getUsageTotals(db) {
  const rows = await db.all('SELECT kind, SUM(count) AS total FROM usage GROUP BY kind');
  const totals = {};
  for (const row of rows) {
    totals[row.kind] = Number(row.total);
  }
  return totals;
}

// ----------------------------------------------------------- initiative_log

const INITIATIVE_COLUMNS = [
  'ts',
  'chat_id',
  'local_time',
  'local_date',
  'weekday',
  'hours_silence',
  'base',
  'weekday_coef',
  'pen_ignore',
  'pen_repeat',
  'chance',
  'roll',
  'decision',
  'reason',
  'type',
  'mode',
  'warmth',
  'gap_min',
];

export async function insertInitiativeLog(db, row) {
  const marks = INITIATIVE_COLUMNS.map(() => '?').join(', ');
  const params = INITIATIVE_COLUMNS.map((column) =>
    row[column] === undefined ? null : row[column],
  );
  await db.run(
    'INSERT INTO initiative_log (' + INITIATIVE_COLUMNS.join(', ') + ') VALUES (' + marks + ')',
    params,
  );
}

export async function getInitiativeLog(db, chatId, limit) {
  const rows = await db.all('SELECT * FROM initiative_log WHERE chat_id = ? ORDER BY id DESC LIMIT ?', [
    String(chatId),
    limit,
  ]);
  return rows.reverse();
}

export async function pruneInitiativeLog(db, chatId, keep) {
  await db.run(
    'DELETE FROM initiative_log WHERE chat_id = ? AND id NOT IN (SELECT id FROM initiative_log WHERE chat_id = ? ORDER BY id DESC LIMIT ?)',
    [String(chatId), String(chatId), keep],
  );
}
