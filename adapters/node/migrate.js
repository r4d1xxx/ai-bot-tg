// Аддитивные миграции схемы для локального SQLite.
//
// Зачем: CREATE TABLE IF NOT EXISTS не трогает уже существующую таблицу.
// Если в новой версии добавили колонку, старая БД останется без неё,
// и INSERT упадёт с «no column named ...» — а вместе с ним умрёт и тик.
// Поэтому после создания схемы добираем недостающие колонки через ALTER TABLE.
//
// Миграция СИНХРОННАЯ: она обязана завершиться до первого запроса к БД,
// иначе первый же INSERT может уехать в таблицу без новой колонки.
import { SCHEMA_SQL } from '../../core/db.js';

// Ожидаемые колонки таблиц, которые менялись между версиями.
// Новые таблицы сюда не нужны: их CREATE TABLE IF NOT EXISTS создаёт целиком.
export const EXPECTED_COLUMNS = {
  initiative_log: [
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
  ],
  messages: ['chat_id', 'role', 'content', 'kind', 'pending', 'image', 'video', 'message_id', 'created_at'],
  chats: [
    'chat_id',
    'persona',
    'model_profile',
    'summary',
    'warmth',
    'warmth_anchor',
    'last_warmth_deltas',
    'short_streak',
    'last_user_message_at',
    'last_bot_message_at',
    'awaiting_reply',
    'pending_initiatives',
    'last_initiative_type',
    'last_initiative_at',
    'muted_until',
    'created_at',
  ],
};

// Тип новой колонки берём из SCHEMA_SQL: ищем строку `имя ТИП` в CREATE TABLE.
export function columnTypeFromSchema(table, column) {
  const match = SCHEMA_SQL.match(
    new RegExp('CREATE TABLE IF NOT EXISTS\\s+' + table + '\\s*\\(([\\s\\S]*?)\\);'),
  );
  if (!match) {
    return null;
  }
  for (const line of match[1].split('\n')) {
    const trimmed = line.trim().replace(/,$/, '');
    const parts = trimmed.split(/\s+/);
    if (parts[0] === column && parts[1]) {
      return parts[1];
    }
  }
  return null;
}

// handle — синхронный DatabaseSync из node:sqlite.
// Возвращает список добавленных колонок.
export function migrateColumnsSync(handle, expected) {
  const added = [];
  for (const table of Object.keys(expected)) {
    const info = handle.prepare('PRAGMA table_info(' + table + ')').all();
    const existing = info.map((row) => row.name);
    for (const column of expected[table]) {
      if (existing.includes(column)) {
        continue;
      }
      const type = columnTypeFromSchema(table, column);
      if (!type) {
        // Нет описания в схеме — не угадываем тип, а падаем громко.
        throw new Error('миграция: неизвестный тип колонки ' + table + '.' + column);
      }
      handle.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + type);
      added.push(table + '.' + column);
    }
  }
  return added;
}
