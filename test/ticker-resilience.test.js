// Регрессия на баг: планировщик тиков умирал, если тик бросал исключение.
// Перепланирование обязано жить в finally обработчика. Если кто-то вернёт
// вызов afterRun() ПОСЛЕ runTask (вне finally) — эти тесты станут красными.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installTickSchedule, startTicker, tickIntervalMs } from '../adapters/node/ticker.js';

// Изолированная обвязка: своя очередь, свой handler, свой bot.
// runTaskImpl задаёт сценарий поведения bot.runTask для каждого теста.
function makeHarness(runTaskImpl) {
  const queue = [];
  let handler = null;
  const tasks = {
    setHandler(fn) {
      handler = fn;
    },
    async enqueue(name, payload, opts) {
      queue.push({ name, payload, delayMs: opts && opts.delayMs ? opts.delayMs : 0 });
    },
  };
  const bot = { runTask: runTaskImpl };
  const log = { error() {}, info() {}, warn() {} };
  return { queue, tasks, bot, log };
}

test('тик, который бросает исключение, не останавливает расписание', async () => {
  const h = makeHarness(async (name) => {
    if (name === 'tick') throw new Error('database is not open');
    return { ok: true };
  });

  // intervalMs не задаём — шаг должен взяться из конфига.
  const { ticker, handler } = await installTickSchedule({ bot: h.bot, tasks: h.tasks, log: h.log });
  assert.equal(h.queue.length, 1, 'стартовый тик поставлен');
  assert.equal(h.queue[0].delayMs, tickIntervalMs(), 'шаг тика из конфига');

  const first = h.queue.shift();
  // Исключение обязано дойти наружу...
  await assert.rejects(() => handler(first.name, first.payload), /database is not open/);

  // ...но расписание уже перепланировано в finally.
  assert.equal(h.queue.length, 1, 'следующий тик поставлен несмотря на падение');
  assert.equal(ticker.stats().scheduled, 2, 'scheduled: старт + новый');
  assert.equal(ticker.stats().completed, 1, 'падение всё равно считается выполненным тиком');
});

test('серия падений подряд не убивает цикл', async () => {
  const h = makeHarness(async (name) => {
    if (name === 'tick') throw new Error('database is not open');
    return { ok: true };
  });

  const { ticker, handler } = await installTickSchedule({
    bot: h.bot,
    tasks: h.tasks,
    log: h.log,
    intervalMs: 1000,
  });

  for (let i = 0; i < 5; i += 1) {
    const task = h.queue.shift();
    await assert.rejects(() => handler(task.name, task.payload), /database is not open/);
    assert.equal(h.queue.length, 1, `после падения №${i + 1} должен быть новый тик`);
    assert.equal(ticker.stats().scheduled, i + 2, 'scheduled растёт на 1 за падение');
  }

  assert.equal(ticker.stats().scheduled, 6, '1 стартовый + 5 перепланирований');
  assert.equal(ticker.stats().completed, 5);
});

test('после stop() упавший тик не ставит следующий', async () => {
  const h = makeHarness(async (name) => {
    if (name === 'tick') throw new Error('database is not open');
    return { ok: true };
  });

  const { ticker, handler } = await installTickSchedule({
    bot: h.bot,
    tasks: h.tasks,
    log: h.log,
    intervalMs: 1000,
  });

  ticker.stop();
  const task = h.queue.shift();
  await assert.rejects(() => handler(task.name, task.payload), /database is not open/);

  assert.equal(h.queue.length, 0, 'после stop() новый тик не ставится');
  assert.equal(ticker.stats().scheduled, 1, 'scheduled не вырос');
  assert.equal(ticker.stats().stopped, true);
});

test('не-tick задача с ошибкой не ставит новый тик', async () => {
  const h = makeHarness(async (name) => {
    if (name === 'flush') throw new Error('flush failed');
    return { ok: true };
  });

  const { ticker, handler } = await installTickSchedule({
    bot: h.bot,
    tasks: h.tasks,
    log: h.log,
    intervalMs: 1000,
  });
  assert.equal(ticker.stats().scheduled, 1, 'только стартовый тик');
  // Убираем стартовый тик из очереди, чтобы видеть только эффект flush.
  h.queue.length = 0;

  await assert.rejects(() => handler('flush', {}), /flush failed/);

  assert.equal(h.queue.length, 0, 'чужую задачу не перепланируют');
  assert.equal(ticker.stats().scheduled, 1);
  assert.equal(ticker.stats().completed, 0, 'completed считает только tick');
});

test('успешный тик возвращает результат runTask наружу', async () => {
  const h = makeHarness(async () => ({ ok: 'done' }));

  const { ticker, handler } = await installTickSchedule({
    bot: h.bot,
    tasks: h.tasks,
    log: h.log,
    intervalMs: 1000,
  });

  const first = h.queue.shift();
  const result = await handler(first.name, first.payload);
  assert.deepEqual(result, { ok: 'done' }, 'результат не теряется');
  assert.equal(ticker.stats().scheduled, 2, 'тик перепланирован');
  assert.equal(h.queue.length, 1);
});

test('после stop() afterRun() не ставит тик', async () => {
  const h = makeHarness(async () => ({ ok: true }));
  // startTicker напрямую и БЕЗ start(): очередь и счётчики пусты,
  // проверяем только поведение afterRun после stop().
  const ticker = startTicker({ tasks: h.tasks, log: h.log, intervalMs: 1000 });

  ticker.stop();
  const result = await ticker.afterRun();

  assert.equal(result, false, 'afterRun после stop() возвращает false');
  assert.equal(h.queue.length, 0, 'новый тик не поставлен');
  assert.equal(ticker.stats().stopped, true);
  // Фактическое поведение ticker.js: проверка stopped идёт ДО completed += 1,
  // поэтому completed не растёт.
  assert.equal(ticker.stats().completed, 0);
  assert.equal(ticker.stats().scheduled, 0, 'schedule() после stop не вызывался');
});
