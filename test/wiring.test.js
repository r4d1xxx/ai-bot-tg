// P0: проверка, что ПЛАНИРОВЩИК реально подключён в рабочем запуске.
// Тест не дергает bot.tick() напрямую: он поднимает настоящий main.js-путь
// (сборка адаптера → бот → расписание) на временной БД и фейковом Telegram,
// и смотрит на очередь адаптера.
//
// Telegram не вызывается: fetch подменяется, long polling в тесте не запускаем.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tuning, tasks as taskNames } from '../config/config.js';
import { createDb } from '../adapters/node/db.js';
import { createKv } from '../adapters/node/kv.js';
import { createTasks } from '../adapters/node/tasks.js';
import { createLogger } from '../core/log.js';
import { createBot } from '../core/pipeline.js';
import { installTickSchedule } from '../adapters/node/ticker.js';

// Ровно тот же порядок, что в main.js: адаптер → бот → boot → расписание.
function bootLikeMain(dbFile, fakeFetch) {
  const logs = [];
  const log = createLogger((line) => {
    logs.push(line);
  });

  const db = createDb(dbFile);
  const now = () => Date.parse('2026-12-11T12:00:00Z');
  const kv = createKv(db, now);
  const tasks = createTasks(log);

  const sent = [];
  const api = {
    async sendMessage(chatId, text) {
      sent.push({ chatId, text });
      return { ok: true };
    },
    async sendChatAction() {
      return { ok: true };
    },
    async getFileContent() {
      return { ok: false, error: { status: 404, description: 'нет' } };
    },
  };

  const bot = createBot({
    adapter: { api, db, fetch: fakeFetch, kv, tasks, now },
    getSecret: () => 'test',
    log,
    random: () => 0.99,
    randomBytes: (count) => new Uint8Array(count).fill(1),
  });

  return { bot, db, tasks, log, logs, sent, kv };
}

const llmFetch = async () => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  async json() {
    return { choices: [{ message: { content: 'ок' } }] };
  },
  async text() {
    return '{"choices":[{"message":{"content":"ок"}}]}';
  },
});

test('после старта, как в main.js, задача tick стоит в очереди адаптера', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tgbot-wire-'));
  try {
    const { bot, db, tasks, log } = bootLikeMain(join(dir, 'bot.sqlite'), llmFetch);
    await bot.boot();

    // До установки расписания тиков нет — это и был баг.
    assert.equal(tasks.stats().pending, 0);

    await installTickSchedule({ bot, tasks, log });

    assert.equal(tasks.stats().pending, 1, 'после старта должен быть поставлен тик');

    tasks.stop();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('настоящий таймер: тик срабатывает сам и перепланирует себя', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tgbot-wire2-'));
  try {
    const logs = [];
    const log = createLogger((line) => {
      logs.push(line);
    });
    const db = createDb(join(dir, 'bot.sqlite'));
    let clock = Date.parse('2026-12-11T12:00:00Z');
    const now = () => clock;
    const kv = createKv(db, now);
    const tasks = createTasks(log);

    const api = {
      async sendMessage() {
        return { ok: true };
      },
      async sendChatAction() {
        return { ok: true };
      },
      async getFileContent() {
        return { ok: false, error: { status: 404, description: 'нет' } };
      },
    };
    const bot = createBot({
      adapter: { api, db, fetch: llmFetch, kv, tasks, now },
      getSecret: () => 'test',
      log,
      random: () => 0.99,
      randomBytes: (count) => new Uint8Array(count).fill(1),
    });
    await bot.boot();

    // Владелец + чат с историей, чтобы тик реально считал шанс.
    const code = await bot.getState('bind_code');
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        from: { id: 777 },
        chat: { id: 100, type: 'private' },
        date: 0,
        text: '/bind ' + code,
      },
    });
    await bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 2,
        from: { id: 777 },
        chat: { id: 100, type: 'private' },
        date: 0,
        text: 'привет',
      },
    });
    await tasks.idle();
    clock += 3 * tuning.time.hour;

    // Короткий шаг, чтобы таймер сработал в пределах теста.
    const { ticker } = await installTickSchedule({ bot, tasks, log, intervalMs: 30 });

    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });

    // Тик отработал и поставил следующий — значит, цепочка живая.
    assert.ok(ticker.stats().completed >= 1, 'тик должен был выполниться хотя бы раз, готово: ' + ticker.stats().completed);
    assert.ok(ticker.stats().scheduled >= 2, 'следующий тик должен быть поставлен');

    const repo = await import('../core/db.js');
    const rows = await repo.getInitiativeLog(db, '100', 10);
    assert.ok(rows.length >= 1, 'тик должен был записать решение в initiative_log');

    ticker.stop();
    tasks.stop();
    await tasks.idle();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
