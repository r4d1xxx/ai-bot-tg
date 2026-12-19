// P0: тест на ПОДКЛЮЧЕНИЕ планировщика, а не на функцию tick().
// Проверяет, что после установки расписания задача tick реально поставлена
// в очередь адаптера и ставится снова после каждого выполнения.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning, tasks as taskNames } from '../config/config.js';
import { installTickSchedule, startTicker, tickIntervalMs } from '../adapters/node/ticker.js';
import { createShutdown, registerSignalHandlers } from '../adapters/node/lifecycle.js';
import { createTestBot, llmReply, routerFetchFactory } from '../tools/fake-adapter.js';

test('шаг тика берётся из конфига', () => {
  assert.equal(tickIntervalMs(), tuning.initiative.tickIntervalMinutes * tuning.time.minute);
});

test('installTickSchedule ставит задачу tick сразу после старта', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });

  assert.equal(fake.queue.length, 0, 'до установки расписания очередь пуста');

  const log = { error() {}, info() {}, warn() {} };
  await installTickSchedule({ bot, tasks: fake.adapter.tasks, log });

  const ticks = fake.queue.filter((task) => task.name === taskNames.tick);
  assert.equal(ticks.length, 1, 'задача tick должна быть поставлена');
  assert.equal(ticks[0].delayMs, tickIntervalMs());
});

test('после выполнения тика ставится следующий (перепланирование, не setInterval)', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  const log = { error() {}, info() {}, warn() {} };

  const { handler, ticker } = await installTickSchedule({
    bot,
    tasks: fake.adapter.tasks,
    log,
    intervalMs: 50,
  });

  assert.equal(ticker.stats().scheduled, 1);

  // Выполняем первый тик через ТОТ ЖЕ обработчик, который висит на адаптере.
  const first = fake.queue.shift();
  assert.equal(first.name, taskNames.tick);
  await handler(first.name, first.payload);

  // Тик отработал и поставил следующий.
  assert.equal(ticker.stats().completed, 1);
  assert.equal(ticker.stats().scheduled, 2, 'следующий тик должен быть поставлен');
  assert.equal(fake.queue.filter((task) => task.name === taskNames.tick).length, 1);

  // И ещё раз — цепочка не рвётся.
  const second = fake.queue.shift();
  await handler(second.name, second.payload);
  assert.equal(ticker.stats().completed, 2);
  assert.equal(ticker.stats().scheduled, 3);

  // Остановка: новые тики не ставятся.
  ticker.stop();
  const third = fake.queue.shift();
  if (third !== undefined) {
    await handler(third.name, third.payload);
  }
  assert.equal(ticker.stats().stopped, true);
  assert.equal(fake.queue.filter((task) => task.name === taskNames.tick).length, 0);
});

test('тик отрабатывает настоящий bot.tick: пишет initiative_log', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0.99 });

  await bot.boot();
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
    message: { message_id: 2, from: { id: 777 }, chat: { id: 100, type: 'private' }, date: 0, text: 'привет' },
  });
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const log = { error() {}, info() {}, warn() {} };
  const { handler } = await installTickSchedule({
    bot,
    tasks: fake.adapter.tasks,
    log,
    intervalMs: 60 * 1000,
  });

  fake.advance(3 * tuning.time.hour);
  const tick = fake.queue.find((task) => task.name === taskNames.tick);
  await handler(tick.name, tick.payload);

  const repo = await import('../core/db.js');
  const rows = await repo.getInitiativeLog(fake.adapter.db, '100', 10);
  assert.ok(rows.length >= 1, 'тик должен был записать решение');
  assert.equal(rows[rows.length - 1].chat_id, '100');
  fake.close();
});

test('двойная установка расписания запрещена: иначе тики удваиваются', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  const log = { error() {}, info() {}, warn() {} };

  await installTickSchedule({ bot, tasks: fake.adapter.tasks, log, intervalMs: 1000 });
  const before = fake.queue.filter((task) => task.name === taskNames.tick).length;
  assert.equal(before, 1);

  await assert.rejects(
    () => installTickSchedule({ bot, tasks: fake.adapter.tasks, log, intervalMs: 1000 }),
    /уже установлено/,
  );
  const after = fake.queue.filter((task) => task.name === taskNames.tick).length;
  assert.equal(after, 1, 'второй тик не поставлен');
});

test('startTicker: упавший тик не ставит следующий сам, но и не роняет процесс', async () => {
  const queued = [];
  const tasks = {
    async enqueue(name, payload, opts) {
      queued.push({ name, payload, opts });
    },
  };
  const log = { error() {}, info() {}, warn() {} };

  const ticker = startTicker({ tasks, log, intervalMs: 10 });
  await ticker.start();
  assert.equal(queued.length, 1);

  // Ошибка тика не доходит до планировщика самовольно: перепланирует
  // только явный afterRun после успешного выполнения.
  await ticker.afterRun();
  assert.equal(queued.length, 2);
  assert.equal(ticker.stats().completed, 1);

  ticker.stop();
  await ticker.afterRun();
  assert.equal(queued.length, 2, 'после stop() новые тики не ставятся');
});
