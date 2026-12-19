import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generationKey,
  currentGeneration,
  nextGeneration,
  isStaleGeneration,
  scheduleFlush,
} from '../core/generations.js';

function fakeKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function fakeTasks() {
  const queue = [];
  return {
    queue,
    async enqueue(name, payload, opts) {
      queue.push({ name, payload, opts });
    },
  };
}

test('ключ поколения укладывается в допустимые символы kv', () => {
  assert.match(generationKey('-1001234567890'), /^[A-Za-z0-9_\-.:/]+$/);
});

test('поколение начинается с 0 и растёт на 1', async () => {
  const kv = fakeKv();
  assert.equal(await currentGeneration(kv, '1'), 0);
  assert.equal(await nextGeneration(kv, '1'), 1);
  assert.equal(await nextGeneration(kv, '1'), 2);
  assert.equal(await currentGeneration(kv, '1'), 2);
});

test('поколения разных чатов не смешиваются', async () => {
  const kv = fakeKv();
  await nextGeneration(kv, '1');
  await nextGeneration(kv, '1');
  assert.equal(await currentGeneration(kv, '2'), 0);
});

test('устаревшая задача помечается устаревшей, свежая — нет', async () => {
  const kv = fakeKv();
  const first = await nextGeneration(kv, '1');
  const second = await nextGeneration(kv, '1');
  assert.equal(await isStaleGeneration(kv, '1', first), true);
  assert.equal(await isStaleGeneration(kv, '1', second), false);
});

test('конкурентные сообщения получают разные gen, первая задача устаревает', async () => {
  const kv = fakeKv();
  const tasks = fakeTasks();
  const adapter = { kv, tasks };

  // Два одновременных вызова: раньше оба читали одно значение и теряли инкремент.
  const gens = await Promise.all([
    scheduleFlush(adapter, '7', 'flush', 4000),
    scheduleFlush(adapter, '7', 'flush', 4000),
  ]);

  assert.equal(gens[0], 1);
  assert.equal(gens[1], 2);
  assert.equal(await currentGeneration(kv, '7'), 2);

  const [first, second] = tasks.queue;
  assert.equal(await isStaleGeneration(kv, '7', first.payload.gen), true);
  assert.equal(await isStaleGeneration(kv, '7', second.payload.gen), false);
});

test('десять конкурентных сообщений дают 1..10 без потерь', async () => {
  const kv = fakeKv();
  const tasks = fakeTasks();
  const adapter = { kv, tasks };

  const gens = await Promise.all(
    Array.from({ length: 10 }, () => scheduleFlush(adapter, '9', 'flush', 10)),
  );
  assert.deepEqual(gens.slice().sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(await currentGeneration(kv, '9'), 10);
  assert.equal(new Set(gens).size, 10, 'все поколения различимы');
});

test('scheduleFlush ставит задачу с задержкой и своим gen', async () => {
  const kv = fakeKv();
  const tasks = fakeTasks();
  const adapter = { kv, tasks };

  const gen1 = await scheduleFlush(adapter, '42', 'flush', 4000);
  const gen2 = await scheduleFlush(adapter, '42', 'flush', 4000);

  assert.equal(gen1, 1);
  assert.equal(gen2, 2);
  assert.equal(tasks.queue.length, 2);
  assert.deepEqual(tasks.queue[0].payload, { chat_id: '42', gen: 1 });
  assert.deepEqual(tasks.queue[1].payload, { chat_id: '42', gen: 2 });
  assert.equal(tasks.queue[0].opts.delayMs, 4000);

  // Первая задача устарела — её flush обязан выйти.
  assert.equal(await isStaleGeneration(kv, '42', tasks.queue[0].payload.gen), true);
  assert.equal(await isStaleGeneration(kv, '42', tasks.queue[1].payload.gen), false);
});

// --- усиление: clampTaskDelay должен реально ограничивать
test('scheduleFlush: отрицательная, NaN и сверхсуточная задержка нормализуются', async () => {
  const cases = [
    [-1, 0],
    [Number.NaN, 0],
    [86400001, 86400000],
  ];
  for (const [input, expected] of cases) {
    const kv = fakeKv();
    const tasks = fakeTasks();
    await scheduleFlush({ kv, tasks }, '5', 'flush', input);
    assert.equal(tasks.queue[tasks.queue.length - 1].opts.delayMs, expected, 'для входа ' + input);
  }
});
