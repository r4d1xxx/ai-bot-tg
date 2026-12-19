// P1/P2: остановка по SIGTERM и SIGINT, права каталога data/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, statSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShutdown, registerSignalHandlers } from '../adapters/node/lifecycle.js';
import { createTasks } from '../adapters/node/tasks.js';
import { createDb } from '../adapters/node/db.js';
import { tuning } from '../config/config.js';

const silentLog = { error() {}, info() {}, warn() {} };

test('SIGTERM и SIGINT оба запускают остановку', async () => {
  const processLike = new EventEmitter();
  const signals = [];
  const shutdown = {
    async run(signal) {
      signals.push(signal);
      return [];
    },
  };
  registerSignalHandlers({ processLike, shutdown, log: silentLog });

  processLike.emit('SIGTERM');
  processLike.emit('SIGINT');
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  assert.deepEqual(signals, ['SIGTERM', 'SIGINT']);
});

test('остановка идёт по шагам по порядку и только один раз', async () => {
  const order = [];
  let exits = 0;
  const shutdown = createShutdown({
    log: silentLog,
    steps: [
      async () => {
        order.push('poll');
      },
      async () => {
        order.push('ticker');
      },
      async () => {
        order.push('tasks');
      },
      async () => {
        order.push('idle');
      },
      async () => {
        order.push('db');
      },
    ],
    exit: () => {
      exits += 1;
    },
  });

  // Два сигнала подряд: шаги не повторяются. Второй сигнал форсирует выход —
  // это осознанное поведение (зависшую остановку надо уметь прервать).
  exits = 0;
  await shutdown.run('SIGTERM').catch(() => {});
  const second = shutdown.run('SIGINT').catch(() => {});

  assert.deepEqual(order, ['poll', 'ticker', 'tasks', 'idle', 'db']);
  assert.ok(exits >= 1, 'выход должен был произойти');
  assert.equal(shutdown.isRunning(), true);

  await second;
});

test('упавший шаг не мешает закрыть остальные', async () => {
  const order = [];
  const shutdown = createShutdown({
    log: silentLog,
    steps: [
      async () => {
        order.push('a');
      },
      async () => {
        throw new Error('сломалось');
      },
      async () => {
        order.push('c');
      },
    ],
    exit: () => {},
  });

  const results = await shutdown.run('SIGTERM');
  assert.deepEqual(order, ['a', 'c']);
  assert.equal(results.length, 3);
  assert.equal(results[1].ok, false);
});

test('tasks.idle ждёт выполняющуюся задачу, stop гасит отложенные', async () => {
  const tasks = createTasks(silentLog);
  let finished = false;
  tasks.setHandler(async (name) => {
    if (name === 'slow') {
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      finished = true;
    }
  });

  await tasks.enqueue('slow', {}, { delayMs: 0 });
  await new Promise((resolve) => {
    setTimeout(resolve, 5);
  });

  assert.equal(tasks.stats().running, 1, 'задача выполняется');
  await tasks.idle();
  assert.equal(finished, true);
  assert.equal(tasks.stats().running, 0);

  await tasks.enqueue('later', {}, { delayMs: 60000 });
  assert.equal(tasks.stats().pending, 1);
  tasks.stop();
  assert.equal(tasks.stats().pending, 0, 'отложенная задача погашена');
});

test('задача до setHandler не теряется: предупреждение и выполнение после установки', async () => {
  const warned = [];
  const tasks = createTasks({
    error: () => {},
    info() {},
    warn: (event, data) => warned.push({ event, data }),
  });

  await tasks.enqueue('tick', {}, { delayMs: 0 });
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });

  // Задача отложена и о ней предупредили — работа не пропала.
  assert.equal(warned.length, 1);
  assert.equal(warned[0].event, 'task_deferred');
  assert.equal(warned[0].data.task, 'tick');
  assert.equal(tasks.stats().deferred, 1);

  const done = [];
  tasks.setHandler(async (name) => {
    done.push(name);
  });
  await tasks.idle();
  assert.deepEqual(done, ['tick']);
  assert.equal(tasks.stats().deferred, 0);
});

test('data/ создаётся с правами 700 (ТЗ)', () => {
  assert.equal(tuning.tech.dirMode, 0o700);

  const dir = mkdtempSync(join(tmpdir(), 'tgbot-mode-'));
  try {
    const dataDir = join(dir, 'data');
    const db = createDb(join(dataDir, 'bot.sqlite'));
    assert.equal(existsSync(dataDir), true);

    // Маска процесса влияет на итог, поэтому проверяем, что группа и другие
    // не получили прав больше положенного.
    const mode = statSync(dataDir).mode & 0o777;
    assert.equal(mode & 0o077, 0, 'группа и остальные не должны иметь доступа, mode=' + mode.toString(8));
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
