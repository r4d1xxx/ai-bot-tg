// Миграция старой БД: новая колонка не должна ронять INSERT,
// иначе тик умирает с «no column named ...» уже на первом прогоне.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../adapters/node/db.js';
import { migrateColumnsSync, EXPECTED_COLUMNS, columnTypeFromSchema } from '../adapters/node/migrate.js';
import { tuning } from '../config/config.js';

// Создаёт БД «как в прошлой версии»: initiative_log без gap_min.
function makeOldDb(file) {
  const handle = new DatabaseSync(file);
  handle.exec(`
    CREATE TABLE initiative_log (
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
      warmth REAL
    );
  `);
  handle.prepare(
    'INSERT INTO initiative_log (ts, chat_id, decision) VALUES (?, ?, ?)',
  ).run(1, '99', 'skip');
  handle.close();
}

function openDb(file) {
  const added = [];
  const db = createDb(file, {
    onMigrate: (names) => {
      for (const name of names) {
        added.push(name);
      }
    },
  });
  db.added = added;
  return db;
}

async function columns(db, table) {
  const rows = await db.all('PRAGMA table_info(' + table + ')');
  return rows.map((row) => row.name);
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tgbot-migrate-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('старая БД без gap_min: колонка добавляется, старые строки целы', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'old.sqlite');
    makeOldDb(file);

    const db = openDb(file);
    try {
      assert.deepEqual(db.added, ['initiative_log.gap_min']);
      assert.ok((await columns(db, 'initiative_log')).includes('gap_min'));

      // Старая строка не потерялась.
      const rows = await db.all('SELECT chat_id, decision, gap_min FROM initiative_log');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].chat_id, '99');
      assert.equal(rows[0].gap_min, null);
    } finally {
      db.close();
    }
  });
});

test('после миграции INSERT с gap_min проходит', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'old2.sqlite');
    makeOldDb(file);

    const db = openDb(file);
    try {
      await db.run(
        'INSERT INTO initiative_log (ts, chat_id, decision, reason, gap_min) VALUES (?, ?, ?, ?, ?)',
        [2, '99', 'fire', null, 45],
      );
      const row = await db.get('SELECT gap_min FROM initiative_log ORDER BY id DESC LIMIT 1');
      assert.equal(row.gap_min, 45);
    } finally {
      db.close();
    }
  });
});

test('повторный запуск на уже мигрированной БД ничего не делает', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'old3.sqlite');
    makeOldDb(file);

    const first = openDb(file);
    const addedFirst = first.added.slice();
    first.close();

    const second = openDb(file);
    try {
      assert.deepEqual(addedFirst, ['initiative_log.gap_min']);
      assert.deepEqual(second.added, [], 'второй запуск ничего не добавляет');
    } finally {
      second.close();
    }
  });
});

test('свежая БД: мигрировать нечего', async () => {
  await withTempDir(async (dir) => {
    const db = openDb(join(dir, 'fresh.sqlite'));
    try {
      assert.deepEqual(db.added, []);
      assert.ok((await columns(db, 'initiative_log')).includes('gap_min'));
    } finally {
      db.close();
    }
  });
});

test('тип новой колонки берётся из схемы, а не угадывается', () => {
  assert.equal(columnTypeFromSchema('initiative_log', 'gap_min'), 'REAL');
  assert.equal(columnTypeFromSchema('initiative_log', 'chat_id'), 'TEXT');
  assert.equal(columnTypeFromSchema('chats', 'created_at'), 'INTEGER');
  assert.equal(columnTypeFromSchema('initiative_log', 'нет_такой'), null);
  assert.equal(columnTypeFromSchema('нет_такой_таблицы', 'ts'), null);
});

test('неизвестная колонка в EXPECTED_COLUMNS — громкая ошибка, а не тишина', () => {
  const handle = new DatabaseSync(':memory:');
  try {
    handle.exec('CREATE TABLE t (a INTEGER)');
    assert.throws(
      () => migrateColumnsSync(handle, { t: ['a', 'нет_в_схеме'] }),
      /неизвестный тип колонки/,
    );
  } finally {
    handle.close();
  }
});

test('все ключи EXPECTED_COLUMNS описаны в схеме', () => {
  for (const table of Object.keys(EXPECTED_COLUMNS)) {
    for (const column of EXPECTED_COLUMNS[table]) {
      assert.ok(columnTypeFromSchema(table, column), table + '.' + column + ' нет в SCHEMA_SQL');
    }
  }
});

test('minGapMs входит в проверяемые лимиты конфига', () => {
  assert.ok(tuning.initiative.minGapMs > 0);
  assert.equal(tuning.initiative.minGapMs, 45 * tuning.time.minute);
});
