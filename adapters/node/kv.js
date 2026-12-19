// Локальный kv поверх SQLite. Соблюдает те же ограничения, что и tgcloud:
// ключ только [A-Za-z0-9_-.:/], значение <= 64 КБ, TTL не дольше 30 дней.
import { tuning } from '../../config/config.js';

const KEY_PATTERN = /^[A-Za-z0-9_\-.:/]+$/;

// Длина строки в UTF-8 байтах (без Buffer: тот же код пойдёт на tgcloud).
function byteLength(str) {
  return new TextEncoder().encode(str).length;
}

function assertKey(key) {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw new Error('kv: недопустимый ключ');
  }
  if (key.length > tuning.tgcloud.kvKeyMaxLen) {
    throw new Error('kv: ключ длиннее лимита платформы');
  }
}

export function createKv(db, now) {
  return {
    async get(key) {
      assertKey(key);
      const row = await db.get('SELECT value, expires_at FROM kv WHERE key = ?', [key]);
      if (!row) {
        return null;
      }
      if (row.expires_at !== null && row.expires_at <= now()) {
        await db.run('DELETE FROM kv WHERE key = ?', [key]);
        return null;
      }
      try {
        return JSON.parse(row.value);
      } catch (err) {
        return row.value;
      }
    },
    async set(key, value, opts) {
      assertKey(key);
      const serialized = JSON.stringify(value);
      // Лимит платформы — в БАЙТАХ: кириллица занимает 2 байта на символ,
      // поэтому serialized.length здесь врёт.
      if (byteLength(serialized) > tuning.tgcloud.kvMaxBytes) {
        throw new Error('kv: значение больше лимита');
      }
      let expiresAt = null;
      if (opts !== undefined && opts !== null && opts.ttlMs !== undefined) {
        const ttl = Number(opts.ttlMs);
        // NaN/Infinity/отрицательное — ошибка, а не «ключ навечно».
        if (!Number.isFinite(ttl) || ttl < 0) {
          throw new Error('kv: некорректный ttlMs');
        }
        expiresAt = now() + Math.min(ttl, tuning.tgcloud.cacheMaxTtlMs);
      }
      await db.run(
        'INSERT INTO kv (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at',
        [key, serialized, expiresAt],
      );
    },
    async delete(key) {
      assertKey(key);
      await db.run('DELETE FROM kv WHERE key = ?', [key]);
    },
  };
}
