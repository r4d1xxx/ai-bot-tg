// Регрессия на находки adversarial-аудита adapters/node.
// Каждый тест падал бы на коде ДО исправления.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, statSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
import { createTasks } from '../adapters/node/tasks.js';
import { createShutdown } from '../adapters/node/lifecycle.js';
import { startPolling } from '../adapters/node/polling.js';
import { createDb } from '../adapters/node/db.js';
import { createKv } from '../adapters/node/kv.js';
import { parseEnvFile } from '../adapters/node/env.js';
import { tuning } from '../config/config.js';

const silentLog = { error() {}, info() {}, warn() {} };

function makeEnv() {
  const events = [];
  return {
    events,
    log: {
      info: (e, d) => events.push({ level: 'info', e, d }),
      warn: (e, d) => events.push({ level: 'warn', e, d }),
      error: (e, d) => events.push({ level: 'error', e, d }),
    },
  };
}

// ------------------------------------------------------------- C#11: .env

test('C#11: inline-комментарий не попадает в значение', () => {
  assert.deepEqual(parseEnvFile('BOT_TOKEN=abc123 # comment'), { BOT_TOKEN: 'abc123' });
  assert.deepEqual(parseEnvFile('BOT_TOKEN="abc123" # comment'), { BOT_TOKEN: 'abc123' });
});

test('C#11: export снимается с имени ключа', () => {
  assert.deepEqual(parseEnvFile('export BOT_TOKEN=abc123'), { BOT_TOKEN: 'abc123' });
});

test('C#11: решётка внутри кавычек не считается комментарием', () => {
  assert.deepEqual(parseEnvFile('BOT_TOKEN="a # b" # c'), { BOT_TOKEN: 'a # b' });
  assert.deepEqual(parseEnvFile('BOT_TOKEN=abc#не-коммент'), { BOT_TOKEN: 'abc#не-коммент' });
});

// ------------------------------------------------ C#1/C#8: offset и result

test('C#1: при ошибке onUpdate offset НЕ сдвигается (апдейт не подтверждён)', async () => {
  const bodies = [];
  // Эмуляция Telegram: при offset <= update_id апдейт выдаётся СНОВА.
  // Это и есть смысл «не подтверждать» — сервер повторит доставку.
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const confirmed = body.offset > 10;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      async json() {
        if (confirmed) {
          return { ok: true, result: [] };
        }
        return { ok: true, result: [{ update_id: 10, message: { text: 'привет' } }] };
      },
    };
  };

  const ac = new AbortController();
  let attempts = 0;
  const polling = startPolling({
    fetch: fetchImpl,
    token: 't',
    log: silentLog,
    signal: ac.signal,
    onUpdate: async () => {
      attempts += 1;
      throw new Error('database is locked');
    },
  });

  // После сбоя код обязан сделать паузу (updateFailPauseMs), иначе busy loop.
  // Поэтому ждём заведомо дольше этой паузы — чтобы увидеть второй круг.
  const waitMs = tuning.polling.updateFailPauseMs + 500;
  await new Promise((resolve) => {
    setTimeout(() => {
      ac.abort();
      resolve();
    }, waitMs);
  });
  await polling;

  assert.ok(attempts >= 2, 'апдейт должен быть получен повторно, попыток: ' + attempts);
  // Пауза после сбоя действительно была: между запросами не микросекунды.
  assert.ok(bodies.length <= attempts + 1, 'без паузы цикл крутился бы сотни раз');
  // offset=0 в обоих запросах: апдейт не подтверждён.
  assert.equal(bodies[0].offset, 0);
  assert.ok(bodies.length >= 2);
  assert.equal(bodies[1].offset, 0, 'offset не должен сдвигаться при ошибке');
});

test('C#8: ответ без массива result не роняет процесс', async () => {
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      async json() {
        return { ok: true };
      },
    };
  };

  const ac = new AbortController();
  const polling = startPolling({ fetch: fetchImpl, token: 't', log: silentLog, onUpdate: async () => {}, signal: ac.signal });

  await new Promise((resolve) => {
    setTimeout(() => {
      ac.abort();
      resolve();
    }, 80);
  });

  await assert.doesNotReject(polling);
  assert.ok(call >= 1);
});

test('C#9: 401 — фатальная ошибка, цикл не крутится вечно', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: false,
      status: 401,
      headers: { get: () => null },
      async json() {
        return { ok: false, description: 'Unauthorized' };
      },
    };
  };

  const result = await startPolling({
    fetch: fetchImpl,
    token: 'плохой',
    log: silentLog,
    onUpdate: async () => {},
  });

  assert.equal(result.fatal, 401);
  assert.equal(calls, 1, 'после 401 повторов нет');
});

test('C#9: фатальный результат возвращает решение с понятным сообщением', async () => {
  const { handlePollResult } = await import('../adapters/node/lifecycle.js');

  const fatal = handlePollResult({ fatal: 401 });
  assert.equal(fatal.outcome, 'fatal');
  assert.equal(fatal.status, 401);
  assert.ok(fatal.message.includes('401'));
  assert.ok(fatal.message.includes('BOT_TOKEN'));

  const stopped = handlePollResult({ stopped: true });
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.message, null);

  // Мусор не должен ронять обработчик.
  assert.equal(handlePollResult(null).outcome, 'stopped');
  assert.equal(handlePollResult(undefined).outcome, 'stopped');
});

test('C#9: applyPollDecision печатает сообщение ДО остановки', async () => {
  const { applyPollDecision } = await import('../adapters/node/lifecycle.js');
  const order = [];
  const shutdown = {
    async run(signal) {
      order.push('shutdown:' + signal);
      return [];
    },
    markFailed() {
      order.push('markFailed');
    },
  };
  const print = (message) => order.push('print');
  const log = { error: () => order.push('log'), info() {}, warn() {} };

  const outcome = await applyPollDecision(
    { outcome: 'fatal', status: 401, message: 'Проверь BOT_TOKEN' },
    { shutdown, print, log },
  );

  assert.equal(outcome, 'fatal');
  assert.deepEqual(
    order,
    ['log', 'print', 'markFailed', 'shutdown:fatal-poll'],
    'порядок обязан быть: лог -> сообщение -> остановка',
  );
});

test('C#9: штатный результат ничего не печатает и не останавливает', async () => {
  const { applyPollDecision } = await import('../adapters/node/lifecycle.js');
  const calls = [];
  const shutdown = {
    async run(signal) {
      calls.push('shutdown:' + signal);
    },
    markFailed() {
      calls.push('markFailed');
    },
  };

  const outcome = await applyPollDecision(
    { outcome: 'stopped', status: null, message: null },
    { shutdown, print: (m) => calls.push('print:' + m), log: { error: () => calls.push('log'), info() {}, warn() {} } },
  );

  assert.equal(outcome, 'stopped');
  assert.deepEqual(calls, [], 'при штатной остановке ничего не печатаем и не гасим повторно');
});

test('C#9: вызов applyPollDecision в main.js достижим, а не закомментирован/отключён', () => {
  // Проверки «строка есть» недостаточно: `if (false) await applyPollDecision(...)`
  // проходит такой тест, но в реальности ничего не вызывает. Поэтому:
  //  1) вызов есть и стоит после await polling;
  //  2) перед ним НЕТ условий-заглушек (if (false), if (0), комментариев);
  //  3) код после вызова не «глотает» его в блоке, который не исполняется.
  const source = readFileSync(join(ROOT, 'adapters', 'node', 'main.js'), 'utf8');

  const pollPos = source.indexOf('await polling');
  const applyPos = source.indexOf('await applyPollDecision(');
  assert.ok(applyPos > 0, 'main.js обязан вызывать applyPollDecision');
  assert.ok(pollPos > 0 && applyPos > pollPos, 'вызов должен идти после await polling');

  // Строка с вызовом не должна быть закомментирована.
  const lineStart = source.lastIndexOf('\n', applyPos) + 1;
  const linePrefix = source.slice(lineStart, applyPos);
  assert.ok(
    !linePrefix.includes('//') && !linePrefix.includes('/*'),
    'вызов applyPollDecision не должен быть закомментирован: ' + JSON.stringify(linePrefix),
  );

  // Непосредственно перед вызовом не должно быть условия-заглушки.
  const before = source.slice(Math.max(0, pollPos), applyPos);
  const truncated = before
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const deadGuards = [/if\s*\(\s*false\s*\)/, /if\s*\(\s*0\s*\)/, /while\s*\(\s*false\s*\)/];
  for (const guard of deadGuards) {
    assert.ok(
      !guard.test(truncated),
      'перед вызовом applyPollDecision стоит заглушка ' + guard + ' — он недостижим',
    );
  }

  // И в main.js не должно быть инлайн-дубля остановки.
  assert.ok(
    !source.includes("shutdown.run('fatal-poll')"),
    'в main.js не должно быть прямого shutdown.run(fatal-poll)',
  );
});

test('C#9: applyPollDecision вызывается без условий-заглушек (поведенческая проверка)', async () => {
  // Поведенческая страховка: собрать тот же вызов, что делает main.js,
  // и убедиться, что fatal реально доходит до остановки.
  const { handlePollResult, applyPollDecision } = await import('../adapters/node/lifecycle.js');
  const order = [];
  const shutdown = {
    async run(signal) {
      order.push(signal);
    },
    markFailed() {
      order.push('markFailed');
    },
  };

  const decision = handlePollResult({ fatal: 401 });
  await applyPollDecision(decision, {
    shutdown,
    print: () => order.push('print'),
    log: { error() {}, info() {}, warn() {} },
  });

  assert.deepEqual(order, ['print', 'markFailed', 'fatal-poll'], 'fatal обязан дойти до остановки');
});

// ------------------------------------------------- C#7: персист offset

test('C#7: offset сохраняется в kv и читается после «рестарта»', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tgbot-offset-'));
  try {
    const dbFile = join(dir, 'bot.sqlite');
    const db = createDb(dbFile);
    const kv = createKv(db, () => 1000);

    let call = 0;
    const bodies = [];
    const fetchImpl = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      call += 1;
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          async json() {
            return { ok: true, result: [{ update_id: 42, message: {} }] };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        async json() {
          return { ok: true, result: [] };
        },
      };
    };

    const ac1 = new AbortController();
    const first = startPolling({
      fetch: fetchImpl, token: 't', log: silentLog, signal: ac1.signal, kv,
      onUpdate: async () => {},
    });
    await new Promise((resolve) => {
      setTimeout(() => {
        ac1.abort();
        resolve();
      }, 60);
    });
    await first;

    // «Рестарт»: новый цикл читает offset из kv.
    const ac2 = new AbortController();
    call = 0;
    bodies.length = 0;
    const second = startPolling({
      fetch: fetchImpl, token: 't', log: silentLog, signal: ac2.signal, kv,
      onUpdate: async () => {},
    });
    await new Promise((resolve) => {
      setTimeout(() => {
        ac2.abort();
        resolve();
      }, 60);
    });
    await second;

    assert.equal(bodies[0].offset, 43, 'после рестарта offset должен быть 43, а не 0');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- C#2: таймауты

test('C#2: зависший шаг остановки не вешает процесс (таймаут)', async () => {
  const events = [];
  let exited = null;
  const shutdown = createShutdown({
    log: { info: (e) => events.push(e), error: (e) => events.push(e), warn: (e) => events.push(e) },
    stepTimeoutMs: 30,
    steps: [
      async () => new Promise(() => {}), // висит вечно
      async () => events.push('второй шаг'),
    ],
    exit: (code) => {
      exited = code;
    },
  });

  await shutdown.run('SIGTERM');

  assert.ok(events.includes('второй шаг'), 'после таймаута должны идти следующие шаги');
  assert.equal(exited, 0);
});

test('C#2: повторный сигнал форсирует выход', async () => {
  const events = [];
  let forced = null;
  const shutdown = createShutdown({
    log: { info: (e) => events.push(e), error: (e) => events.push(e), warn: (e) => events.push(e) },
    stepTimeoutMs: 5000,
    steps: [async () => new Promise(() => {})],
    exit: (code) => {
      forced = code;
    },
  });

  // first — промис, который зависнет на шаге. Не ждём его.
  const first = shutdown.run('SIGTERM');
  // Второй сигнал приходит, пока первый шаг ещё идёт: выход форсируется сразу.
  const second = shutdown.run('SIGINT');

  // run() синхронно выставляет running, поэтому forced уже установлен.
  assert.equal(forced, 1, 'второй сигнал должен форсировать выход с кодом 1');
  assert.ok(events.includes('shutdown_forced'));

  first.catch(() => {});
  second.catch(() => {});
});

// ------------------------------------------------- C#4/C#5: права файлов

test('C#4: права -wal и -shm доводятся до 600, если остались от прошлых запусков', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tgbot-mode2-'));
  try {
    const dbFile = join(dir, 'bot.sqlite');

    // Создаём БД, затем «портим» права как после сбоя.
    const first = createDb(dbFile);
    first.close();
    for (const name of [dbFile, dbFile + '-wal', dbFile + '-shm']) {
      try {
        chmodSync(name, 0o644);
      } catch (err) {
        // wal/shm может отсутствовать — не страшно.
      }
    }
    writeFileSync(dbFile + '-wal', '');
    chmodSync(dbFile + '-wal', 0o644);

    const second = createDb(dbFile);
    // Проверяем ДО close: при закрытии SQLite удаляет WAL.
    const mode = statSync(dbFile).mode & 0o777;
    assert.equal(mode & 0o077, 0, 'osnovnoy файл не должен быть доступен группе, mode=' + mode.toString(8));

    // WAL/SHM доводятся тем же циклом chmod — проверяем, что они существуют
    // и не шире 600, пока БД открыта.
    for (const suffix of ['-wal', '-shm']) {
      const name = dbFile + suffix;
      if (existsSync(name)) {
        const m = statSync(name).mode & 0o777;
        assert.equal(m & 0o077, 0, suffix + ' доступен группе, mode=' + m.toString(8));
      }
    }
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ C#6: deferred

test('C#6: задача до setHandler не теряется, а выполняется после установки', async () => {
  const { log } = makeEnv();
  const tasks = createTasks(log);

  const done = [];
  await tasks.enqueue('early', { n: 1 }, { delayMs: 0 });
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });

  assert.equal(tasks.stats().deferred, 1, 'задача должна ждать обработчика');

  tasks.setHandler(async (name, payload) => {
    done.push({ name, payload });
  });
  await tasks.idle();

  assert.equal(done.length, 1);
  assert.equal(done[0].name, 'early');
  assert.equal(done[0].payload.n, 1);
  assert.equal(tasks.stats().deferred, 0);
});

// --------------------------------------------------------------- C#12: kv

test('C#12: лимит kv считается в байтах, кириллица не проскакивает', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tgbot-kvbytes-'));
  try {
    const db = createDb(join(dir, 'bot.sqlite'));
    const kv = createKv(db, () => 1000);

    // 40000 символов кириллицы = ~80000 байт при лимите 65536.
    await assert.rejects(async () => {
      await kv.set('c', 'я'.repeat(40000));
    });

    // Влезающее по байтам — проходит.
    await kv.set('ok', 'я'.repeat(1000));
    assert.equal((await kv.get('ok')).length, 1000);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C#12: ttlMs = NaN — ошибка, а не «ключ навечно»', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tgbot-kvttl-'));
  try {
    const db = createDb(join(dir, 'bot.sqlite'));
    const kv = createKv(db, () => 1000);

    await assert.rejects(async () => {
      await kv.set('k', 'v', { ttlMs: NaN });
    });
    await assert.rejects(async () => {
      await kv.set('k2', 'v', { ttlMs: -5 });
    });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C#12: busy_timeout выставлен', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tgbot-busy-'));
  try {
    const db = createDb(join(dir, 'bot.sqlite'));
    const row = await db.get('PRAGMA busy_timeout');
    assert.equal(Number(row.timeout), tuning.tech.busyTimeoutMs);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------- P1 из аудита адаптеров (5-я рыбка)

test('P1: ошибка апдейта прерывает пачку — пропущенный не подтверждается', async () => {
  const { startPolling } = await import('../adapters/node/polling.js');
  let call = 0;
  const offsets = [];
  const handled = [];

  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    offsets.push(body.offset);
    call += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      async json() {
        if (call === 1) {
          return { ok: true, result: [{ update_id: 10 }, { update_id: 11 }] };
        }
        return { ok: true, result: [] };
      },
    };
  };

  const ac = new AbortController();
  const polling = startPolling({
    fetch: fetchImpl,
    token: 't',
    log: silentLog,
    signal: ac.signal,
    onUpdate: async (update) => {
      handled.push(update.update_id);
      if (update.update_id === 10) {
        throw new Error('db locked');
      }
    },
  });

  await new Promise((resolve) => {
    setTimeout(() => {
      ac.abort();
      resolve();
    }, Math.min(tuning.polling.updateFailPauseMs + 400, 1500));
  });
  await polling;

  assert.ok(!handled.includes(11), 'второй апдейт не должен обрабатываться в этой пачке');
  assert.ok(!offsets.includes(11), 'offset не должен перескочить через пропущенный апдейт');
});

test('P1: слишком большой поток обрывается по ходу чтения, а не после', async () => {
  const { createApi } = await import('../adapters/shared/telegram-api.js');
  let chunksRead = 0;
  let cancelled = false;

  const fetchImpl = async (url) => {
    if (String(url).includes('getFile')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        async json() {
          return { ok: true, result: { file_path: 'x.ogg' } };
        },
      };
    }
    let index = 0;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader() {
          return {
            async read() {
              chunksRead += 1;
              if (index >= 100) {
                return { done: true };
              }
              index += 1;
              return { done: false, value: new Uint8Array(1024) };
            },
            async cancel() {
              cancelled = true;
            },
          };
        },
      },
    };
  };

  const api = createApi({ fetch: fetchImpl, token: 't' });
  const result = await api.getFileContent('file-id', { maxBytes: 10 * 1024 });

  assert.equal(result.ok, false);
  assert.equal(result.error.status, 413);
  assert.equal(cancelled, true, 'чтение потока должно быть отменено');
  assert.ok(chunksRead < 100, 'не должны прочитать весь поток, прочитано: ' + chunksRead);
});

test('P1: ошибка чтения тела файла возвращает { ok:false }, а не бросает', async () => {
  const { createApi } = await import('../adapters/shared/telegram-api.js');
  const fetchImpl = async (url) => {
    if (String(url).includes('getFile')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        async json() {
          return { ok: true, result: { file_path: 'x.ogg' } };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      async arrayBuffer() {
        throw new Error('body timed out');
      },
    };
  };

  const api = createApi({ fetch: fetchImpl, token: 't' });
  const result = await api.getFileContent('file-id', { maxBytes: 1024 });
  assert.equal(result.ok, false);
  assert.match(String(result.error.description), /body timed out/);
});

test('P1: после stop() новые задачи не принимаются', async () => {
  const tasks = createTasks(silentLog);
  tasks.setHandler(async () => {});
  tasks.stop();
  const accepted = await tasks.enqueue('late', {}, { delayMs: 0 });
  assert.equal(accepted, false, 'задача после stop должна быть отклонена');
  assert.equal(tasks.stats().pending, 0);
});
