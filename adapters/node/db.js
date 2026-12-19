// Локальная БД: node:sqlite. Схема общая с tgcloud (core/db.js),
// плюс своя таблица kv — на tgcloud kv даёт платформа.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { SCHEMA_SQL } from '../../core/db.js';
import { tuning } from '../../config/config.js';
import { migrateColumnsSync, EXPECTED_COLUMNS } from './migrate.js';

const KV_SQL = `
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER
);
`;

// options.onMigrate(added) — необязательный колбэк диагностики: какие колонки
// догружены в старую БД. Сам объект db остаётся ровно { run, get, all, exec, close }:
// core не должен видеть миграционную кухню.
export function createDb(file, options) {
  mkdirSync(dirname(file), { recursive: true, mode: tuning.tech.dirMode });
  const existed = existsSync(file);
  const handle = new DatabaseSync(file);
  // Файл БД и его WAL/SHM содержат переписку: если они остались от прежних
  // запусков с широкими правами, сужаем. umask на готовые файлы не действует,
  // а в -wal лежат самые свежие строки.
  if (existed) {
    for (const name of [file, file + '-wal', file + '-shm']) {
      try {
        chmodSync(name, tuning.bind.fileMode);
      } catch (err) {
        // Файла может не быть (нет WAL) или нет прав — не повод не запускаться.
      }
    }
  }
  // Второе подключение (бэкап, внешний скрипт) не должно падать с
  // «database is locked» мгновенно.
  handle.exec('PRAGMA busy_timeout = ' + tuning.tech.busyTimeoutMs);
  handle.exec('PRAGMA journal_mode = WAL');
  // Внешние ключи отключены — как на tgcloud, целостность держим в коде.
  handle.exec('PRAGMA foreign_keys = OFF');
  handle.exec(SCHEMA_SQL);
  handle.exec(KV_SQL);

  // Колонки, добавленные в этой версии (старая БД могла их не иметь).
  // Миграция синхронная — до первого запроса, иначе INSERT уедет в старую схему.
  const migrated = migrateColumnsSync(handle, EXPECTED_COLUMNS);
  if (migrated.length > 0 && options && typeof options.onMigrate === 'function') {
    options.onMigrate(migrated);
  }

  const repo = {
    async run(sql, params) {
      const result = handle.prepare(sql).run(...(params === undefined ? [] : params));
      return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
    },
    async get(sql, params) {
      const row = handle.prepare(sql).get(...(params === undefined ? [] : params));
      return row === undefined ? null : row;
    },
    async all(sql, params) {
      return handle.prepare(sql).all(...(params === undefined ? [] : params));
    },
    async exec(sql) {
      handle.exec(sql);
    },
    close() {
      handle.close();
    },
  };

  return repo;
}
