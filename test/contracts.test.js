import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tuning } from '../config/config.js';
import { scanCore } from '../tools/check-core.js';
import { createFakeAdapter } from '../tools/fake-adapter.js';
import { searchCacheKey } from '../core/search.js';
import { generationKey } from '../core/generations.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('core/: нет node:, таймеров, axios/telegraf/grammy, process., require( и чисел кроме 0/1', () => {
  const violations = scanCore(join(root, 'core'));
  assert.deepEqual(violations, []);
});

test('интерфейс адаптера — ровно { api, db, fetch, kv, tasks, now }', () => {
  const fake = createFakeAdapter({});
  assert.deepEqual(Object.keys(fake.adapter).sort(), ['api', 'db', 'fetch', 'kv', 'now', 'tasks']);
  fake.close();
});

test('контракт api: sendMessage, sendChatAction, getFileContent, реакции и правка', () => {
  const fake = createFakeAdapter({});
  assert.deepEqual(Object.keys(fake.adapter.api).sort(), [
    'editMessageText',
    'getFileContent',
    'sendChatAction',
    'sendMessage',
    'setMessageReaction',
  ]);
  fake.close();
});

test('контракт kv: get, set, delete; ключи и размер значения проверяются', async () => {
  const fake = createFakeAdapter({});
  const kv = fake.adapter.kv;

  await kv.set('gen:1', 5);
  assert.equal(await kv.get('gen:1'), 5);
  await kv.delete('gen:1');
  assert.equal(await kv.get('gen:1'), null);

  await assert.rejects(async () => {
    await kv.set('плохой ключ', 1);
  });
  await assert.rejects(async () => {
    await kv.set('big', 'x'.repeat(70 * 1024));
  });
  fake.close();
});

test('ключи kv от core укладываются в лимит платформы (128 символов)', () => {
  const limit = tuning.tgcloud.kvKeyMaxLen;
  const queries = [
    'курс доллара сегодня',
    'погода в москве на неделю вперёд',
    'a'.repeat(200),
    'я'.repeat(200),
    'x',
  ];
  for (const query of queries) {
    const key = searchCacheKey(query);
    assert.ok(key.length <= limit, 'ключ поиска длиннее лимита: ' + key.length);
    assert.match(key, /^[A-Za-z0-9_\-.:/]+$/);
  }
  assert.ok(generationKey('1234567890123').length <= limit);
  assert.ok(('bind_attempts:1234567890123').length <= limit);
  assert.ok(('cb:' + 'main').length <= limit);
});

test('локальный kv отклоняет слишком длинный ключ, как это сделает платформа', async () => {
  const fake = createFakeAdapter({});
  const kv = fake.adapter.kv;
  await assert.rejects(async () => {
    await kv.set('a'.repeat(tuning.tgcloud.kvKeyMaxLen + 1), 1);
  });
  await kv.set('a'.repeat(tuning.tgcloud.kvKeyMaxLen), 1);
  assert.equal(await kv.get('a'.repeat(tuning.tgcloud.kvKeyMaxLen)), 1);
  fake.close();
});

test('контракт db: run, get, all', async () => {
  const fake = createFakeAdapter({});
  const db = fake.adapter.db;
  assert.deepEqual(Object.keys(db).sort(), ['all', 'close', 'exec', 'get', 'run']);

  await db.run('INSERT INTO state (key, value) VALUES (?, ?)', ['k', '"v"']);
  const row = await db.get('SELECT * FROM state WHERE key = ?', ['k']);
  assert.equal(row.key, 'k');
  assert.equal(row.value, '"v"');
  assert.equal((await db.all('SELECT * FROM state')).length, 1);
  assert.equal(await db.get('SELECT * FROM state WHERE key = ?', ['нет']), null);
  fake.close();
});
