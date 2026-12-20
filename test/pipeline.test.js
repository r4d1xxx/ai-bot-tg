// Интеграционные тесты конвейера на тестовом стенде: настоящая БД в памяти,
// фейковые api / fetch / задачи. Сеть не используется.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning, texts, providers } from '../config/config.js';
import * as repo from '../core/db.js';
import { createTestBot, llmReply, jsonResponse, messageUpdate, routerFetchFactory } from '../tools/fake-adapter.js';

const CHAT = '100';
const OWNER = '777';
const STRANGER = '999';

// Роутер fetch: обработчик выбирается по фрагменту URL.
function routerFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const raw = init && init.body ? init.body : null;
    calls.push({ url, init, body: typeof raw === 'string' ? JSON.parse(raw) : null, rawBody: raw });
    for (const entry of handlers) {
      if (url.includes(entry[0])) {
        return entry[1](url, init, calls.length);
      }
    }
    throw new Error('неизвестный URL: ' + url);
  };
  return { fetchImpl, calls };
}

// Последовательность ответов LLM.
function llmSequence(replies) {
  let index = 0;
  return () => {
    const reply = replies[index];
    index += 1;
    if (reply === undefined) {
      throw new Error('нет подготовленного ответа LLM');
    }
    return reply;
  };
}

function serperOnce(payload) {
  let count = 0;
  const handler = () => {
    count += 1;
    return jsonResponse(200, payload);
  };
  handler.calls = () => count;
  return handler;
}

async function bindOwner(bot) {
  const boot = await bot.boot();
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/bind ' + boot.code));
  return boot.code;
}

// Выполняет очередь, пока не дойдёт до warmup: пауза «печатает…» может
// занимать несколько шагов, и число зависит от длины текста.
async function drainUntilWarmup(bot, fake, maxSteps = 60) {
  let steps = 0;
  while (fake.queue.length > 0 && steps < maxSteps) {
    if (fake.queue[0].name === 'warmup') {
      return steps;
    }
    const task = fake.queue.shift();
    await bot.runTask(task.name, task.payload);
    steps += 1;
  }
  return steps;
}

function lastSent(fake) {
  return fake.sent[fake.sent.length - 1];
}

// ------------------------------------------------------------------ S1: /bind

test('S1: первый старт генерирует код >= 32 символов, чужой код отклоняется', async () => {
  const codes = [];
  let bound = 0;
  const { bot, fake } = createTestBot({
    fetch: routerFetch([['chat/completions', () => llmReply('ок')]]).fetchImpl,
    hooks: {
      async onBindCode(code) {
        codes.push(code);
      },
      async onBound() {
        bound += 1;
      },
    },
  });

  const boot = await bot.boot();
  assert.equal(boot.owner, false);
  assert.ok(boot.code.length >= 32, 'длина кода ' + boot.code.length);
  assert.deepEqual(codes, [boot.code]);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/bind неверный'));
  assert.equal(lastSent(fake).text, texts.bindWrong);
  assert.equal(await bot.getState('owner_id'), null);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/bind ' + boot.code));
  assert.equal(lastSent(fake).text, texts.bindOk);
  assert.equal(await bot.getState('owner_id'), OWNER);
  assert.equal(await bot.getState('bind_code'), null);
  assert.equal(bound, 1);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/bind ' + boot.code));
  assert.equal(lastSent(fake).text, texts.alreadyBound);
});

test('S1: 6-я попытка /bind за 10 минут блокируется даже с верным кодом', async () => {
  const { bot, fake } = createTestBot({
    fetch: routerFetch([['chat/completions', () => llmReply('ок')]]).fetchImpl,
  });
  const boot = await bot.boot();

  for (let attempt = 0; attempt < tuning.bind.maxAttempts; attempt += 1) {
    await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/bind неверный'));
    assert.equal(lastSent(fake).text, texts.bindWrong, 'попытка ' + (attempt + 1));
  }

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/bind ' + boot.code));
  assert.equal(lastSent(fake).text, texts.bindRateLimited);
  assert.equal(await bot.getState('owner_id'), null);

  // Через окно лимит сбрасывается.
  fake.advance(tuning.bind.windowMs);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/bind ' + boot.code));
  assert.equal(lastSent(fake).text, texts.bindOk);
  assert.equal(await bot.getState('owner_id'), OWNER);
});

test('S1: не-владелец получает один вежливый отказ и больше ничего', async () => {
  const { bot, fake } = createTestBot({
    fetch: routerFetch([['chat/completions', () => llmReply('ок')]]).fetchImpl,
  });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, STRANGER, 'привет'));
  assert.equal(fake.sent.length, before + 1);
  assert.equal(lastSent(fake).text, texts.refusal);

  // Второе сообщение и команда — тишина.
  await bot.handleUpdate(messageUpdate(CHAT, STRANGER, 'ещё раз'));
  await bot.handleUpdate(messageUpdate(CHAT, STRANGER, '/status'));
  assert.equal(fake.sent.length, before + 1);

  // В БД чужака ничего нет.
  assert.equal(await repo.countMessages(fake.adapter.db, CHAT), 0);

  // После кулдауна — снова один отказ.
  fake.advance(tuning.bind.refuseCooldownMs);
  await bot.handleUpdate(messageUpdate(CHAT, STRANGER, 'снова я'));
  assert.equal(fake.sent.length, before + 2);
  assert.equal(lastSent(fake).text, texts.refusal);
});

// ------------------------------------------------------------- B1: склейка

test('B1: три сообщения подряд склеиваются, устаревшие задачи не срабатывают', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ответ')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'как дела'));
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'я тут'));

  assert.equal(fake.queue.length, 3);
  assert.deepEqual(
    fake.queue.map((task) => task.payload.gen),
    [1, 2, 3],
  );
  assert.equal(fake.queue[0].delayMs, tuning.glue.debounceMs);

  const stale1 = await bot.runTask('flush', fake.queue[0].payload);
  const stale2 = await bot.runTask('flush', fake.queue[1].payload);
  assert.equal(stale1.skipped, 'stale');
  assert.equal(stale2.skipped, 'stale');
  assert.equal(calls.length, 0, 'устаревшая задача не вызвала LLM');

  await bot.runTask('flush', fake.queue[2].payload);
  assert.equal(calls.length, 1);
  const messages = calls[0].body.messages;
  assert.equal(messages[messages.length - 1].content, 'привет\nкак дела\nя тут');
});

test('B1: устаревший ответ не досылается, если юзер написал снова', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('первый ответ')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await bot.runTask('flush', fake.queue.shift().payload);
  assert.equal(fake.queue.length, 1);
  assert.equal(fake.queue[0].name, 'send-chunk');

  // Юзер пишет снова до отправки первого ответа.
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'и ещё'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'первый ответ');
});

// ------------------------------------------------------------- B2: ответ

test('B2: ответ режется по |||, перед каждым куском typing и пауза по длине', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('привет|||как дела?')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await bot.runTask('flush', fake.queue.shift().payload);

  // Первый шаг — «печатает…», затем задача с паузой.
  const first = fake.queue.shift();
  const typing = await bot.runTask('send-chunk', first.payload);
  assert.equal(typing.typing, 0);
  assert.equal(fake.actions.length, 1);
  assert.equal(fake.actions[0].action, 'typing');

  // Каждый шаг паузы не длиннее typingRefreshMs. Задачу не выбрасываем:
  // вернуть её в очередь, иначе цепочка отправки оборвётся.
  const next = fake.queue.shift();
  assert.ok(next.delayMs <= tuning.reply.typingRefreshMs, 'шаг паузы ' + next.delayMs);
  fake.queue.unshift(next);

  // Досидываем всё остальное: паузы, куски, завершение.
  await fake.adapter.tasks.drain(bot.runTask, 120);

  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 2);
  assert.equal(replies[0].text, 'привет');
  assert.equal(replies[1].text, 'как дела?');
  assert.equal(replies[0].parseMode, 'HTML');

  const chat = await bot.getChat(CHAT);
  assert.equal(chat.awaiting_reply, 1);
  assert.equal(await repo.countMessages(fake.adapter.db, CHAT), 2);
});

test('B2: длинный ответ режется на куски не длиннее лимита Telegram', async () => {
  const long = 'а'.repeat(tuning.reply.maxChunkChars + 100);
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply(long)]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'длинно'));
  // Длинный кусок печатается до 60 с шагами по 4 с: это много задач.
  await fake.adapter.tasks.drain(bot.runTask, 120);

  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 2);
  for (const reply of replies) {
    assert.ok(reply.text.length <= tuning.reply.maxChunkChars);
  }
});

// Telegram гасит индикатор «печатает…» примерно через 5 с, поэтому долгая
// пауза режется на шаги: индикатор продлевается, а не гаснет молча.
test('B2: долгая пауза продлевает «печатает…» до отправки', async () => {
  const text = 'а'.repeat(40); // заметно больше шага продления
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply(text)]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await bot.runTask('flush', fake.queue.shift().payload);

  const first = fake.queue.shift();
  assert.equal(first.payload.phase, 'typing');
  await bot.runTask(first.name, first.payload);
  assert.equal(fake.actions.length, 1);

  const second = fake.queue.shift();
  assert.equal(second.payload.phase, 'typing', 'индикатор должен продлеваться');
  assert.equal(second.delayMs, tuning.reply.typingRefreshMs, 'шаг продления из конфига');
  await bot.runTask(second.name, second.payload);
  assert.equal(fake.actions.length, 2);

  await fake.drainSend();
  assert.ok(fake.actions.length >= 3, 'индикатор продлевался несколько раз: ' + fake.actions.length);
  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, text);
});

test('B2: короткая пауза не дробится на лишние шаги', async () => {
  const text = 'ок'; // пауза ~1.4 с, меньше шага продления
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply(text)]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await bot.runTask('flush', fake.queue.shift().payload);
  await fake.drainSend();

  // Один typing + одна отправка.
  assert.equal(fake.actions.length, 1, 'шагов «печатает…»: ' + fake.actions.length);
  assert.equal(fake.sent.length - before, 1);
});

// ------------------------------------------- P0 из аудита оркестратора

test('P0: старый ответ не удаляет новый outbox', async () => {
  const replies = ['OLD', 'NEW'];
  let n = 0;
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply(replies[n++] || 'X')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  const takeFlush = () => {
    const i = fake.queue.findIndex((t) => t.name === 'flush');
    return fake.queue.splice(i, 1)[0];
  };

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'первое'));
  await bot.runTask('flush', takeFlush().payload);
  const oldOutbox = await bot.getState('outbox:' + CHAT);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'второе'));
  await bot.runTask('flush', takeFlush().payload);
  const newOutbox = await bot.getState('outbox:' + CHAT);

  assert.notEqual(oldOutbox.id, newOutbox.id, 'id outbox должны различаться');

  // Старая отправка завершается — она не имеет права снести новый outbox.
  fake.queue.length = 0;
  await bot.runTask('send-chunk', { chat_id: CHAT, outbox_id: oldOutbox.id, idx: 1, phase: 'text' });

  const after = await bot.getState('outbox:' + CHAT);
  assert.notEqual(after, null, 'новый outbox не должен исчезнуть');
  assert.equal(after.id, newOutbox.id);
});

test('P0: /reset во время ответа LLM не возвращает старую беседу', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { fetchImpl } = routerFetchFactory([
    ['chat/completions', async () => {
      await gate;
      return llmReply('секрет из старой беседы');
    }],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'секретное'));
  const pending = bot.runTask('flush', fake.queue[0].payload);
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/reset'));
  release();
  const result = await pending;

  assert.deepEqual(result, { skipped: 'stale_after_llm' }, 'старый ответ должен быть отброшен');
  assert.equal(await bot.getState('outbox:' + CHAT), null, 'outbox не создаётся');
  const rows = await repo.countMessages(fake.adapter.db, CHAT);
  assert.equal(rows, 0, 'память остаётся пустой');
});

test('P0: пачка больше лимита обрабатывается продолжением, хвост не ви��нет', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('ответ')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  const total = tuning.glue.maxMessages + 1;
  for (let i = 1; i <= total; i += 1) {
    await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'm' + i));
  }

  const lastFlush = fake.queue[fake.queue.length - 1];
  await bot.runTask('flush', lastFlush.payload);

  const leftAfterFirst = await repo.countPendingMessages(fake.adapter.db, CHAT);
  assert.equal(leftAfterFirst, 1, 'один хвостовой остаток');

  // Продолжение — это flush, поставленный ПОСЛЕ обработки (свежий gen).
  const continuation = fake.queue.filter((t) => t.name === 'flush').pop();
  assert.ok(continuation !== undefined, 'продолжение поставлено');

  await bot.runTask('flush', continuation.payload);
  assert.equal(await repo.countPendingMessages(fake.adapter.db, CHAT), 0, 'хвост обработан');
});

test('P0: при переполненной сводке новые сообщения не теряются бесследно', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('НОВЫЙ-ФАКТ')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  // Сначала создаём чат, потом заполняем сводку до предела.
  await bot.updateChat(CHAT, { summary: 'x'.repeat(tuning.memory.summaryMaxChars) });

  for (let i = 0; i < tuning.memory.maxMessages + 2; i += 1) {
    await repo.addMessage(fake.adapter.db, {
      chat_id: CHAT,
      role: 'user',
      content: 'сообщение ' + i,
      pending: 0,
      created_at: bot.now() + i,
    });
  }

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'новое'));
  await fake.adapter.tasks.drain(bot.runTask, 40);

  const chat = await bot.getChat(CHAT);
  const rows = await repo.countMessages(fake.adapter.db, CHAT);
  assert.ok(chat !== null);
  // Инвариант: память не должна стать пустой. Либо факт попал в сводку,
  // либо история сохранилась.
  assert.ok(rows > 0 || (chat.summary || '').includes('НОВЫЙ-ФАКТ'), 'память потеряна');
});

test('P1: чужой /bind не обходит правило одного отказа', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, STRANGER, '/bind какой-то'));
  await bot.handleUpdate(messageUpdate(CHAT, STRANGER, '/bind ещё'));
  const replies = fake.sent.slice(before).map((m) => m.text);

  assert.equal(replies.length, 1, 'ровно одно сообщение чужому');
  assert.equal(replies[0], texts.refusal);
});

// ------------------------------------------------------------- B3: поиск

test('B3: тег <search> не уходит юзеру, выдача попадает во второй запрос', async () => {
  const serper = serperOnce({
    organic: [{ title: 'Курс доллара', link: 'https://x', snippet: 'около 90 рублей' }],
  });
  const { fetchImpl, calls } = routerFetch([
    [
      'chat/completions',
      llmSequence([llmReply('<search>курс доллара</search>'), llmReply('около 90 рублей')]),
    ],
    ['serper.dev', serper],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'сколько доллар?'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  assert.equal(serper.calls(), 1);
  const llmCalls = calls.filter((call) => call.url.includes('chat/completions'));
  assert.equal(llmCalls.length, 2);
  const second = JSON.stringify(llmCalls[1].body.messages);
  assert.ok(second.includes('Курс доллара'));
  assert.ok(second.includes('результаты поиска'));

  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'около 90 рублей');
  assert.ok(!replies[0].text.includes('search'));

  // Кредиты поиска потрачены один раз.
  assert.equal(await repo.getUsage(fake.adapter.db, bot.dayKey(), 'search'), 1);
});

test('B3: повторный запрос не тратит кредиты — работает кэш', async () => {
  const serper = serperOnce({
    organic: [{ title: 'Курс доллара', link: 'https://x', snippet: 'около 90 рублей' }],
  });
  const { fetchImpl } = routerFetch([
    [
      'chat/completions',
      llmSequence([
        llmReply('<search>курс доллара</search>'),
        llmReply('около 90 рублей'),
        llmReply('<search>курс доллара</search>'),
        llmReply('всё ещё 90'),
      ]),
    ],
    ['serper.dev', serper],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'сколько доллар?'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'а сейчас?'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  assert.equal(serper.calls(), 1);
  assert.equal(await repo.getUsage(fake.adapter.db, bot.dayKey(), 'search'), 1);
});

test('B3: исчерпанные кредиты — «не могу поискать сейчас» без падения', async () => {
  const { fetchImpl, calls } = routerFetch([
    ['chat/completions', () => llmReply('<search>что угодно</search>')],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await repo.bumpUsage(fake.adapter.db, bot.dayKey(), CHAT, 'search', tuning.search.dailyLimit);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'найди'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, texts.noSearchCredits);
  assert.equal(calls.filter((call) => call.url.includes('serper')).length, 0);
});

// ------------------------------------------------------------- S5: бюджет

test('без LLM-ключа юзер получает «не настроен», а не «что-то сломалось»', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('не должен')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, getSecret: () => undefined });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  assert.equal(calls.length, 0, 'без ключа в сеть не идём');
  assert.equal(lastSent(fake).text, texts.noLlmKey);
  assert.equal(fake.sent.length, before + 1);
});

test('без Serper-ключа поиск не предлагается модели: просто отвечает', async () => {
  const llmPrompts = [];
  const { fetchImpl } = routerFetch([
    [
      'chat/completions',
      (url, init) => {
        llmPrompts.push(JSON.parse(init.body).messages[0].content);
        return llmReply('просто ответ');
      },
    ],
  ]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    getSecret: (name) => (name === 'SERPER_API_KEY' ? undefined : 'sk-test'),
  });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'какая погода?'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  assert.ok(!llmPrompts[0].includes('<search>'), 'подсказка про поиск не должна попадать в промпт');
  assert.equal(lastSent(fake).text, 'просто ответ');
});

test('S5: дневной лимит LLM — вежливое «занят» без вызова модели', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('не должен')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await repo.bumpUsage(fake.adapter.db, bot.dayKey(), CHAT, 'llm', tuning.budget.llmCallsPerDay);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  assert.equal(calls.length, 0);
  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, texts.busy);
});

// --------------------------------------------------------- повтор с backoff

test('повтор: 500 -> задача llm-retry с backoff -> ответ доходит', async () => {
  const { fetchImpl, calls } = routerFetch([
    ['chat/completions', llmSequence([jsonResponse(500, {}), llmReply('всё хорошо')])],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await bot.runTask('flush', fake.queue.shift().payload);

  assert.equal(calls.length, 1);
  const retry = fake.queue.shift();
  assert.equal(retry.name, 'llm-retry');
  assert.ok(retry.delayMs >= tuning.llm.backoffBaseMs);

  await bot.runTask('llm-retry', retry.payload);
  await fake.adapter.tasks.drain(bot.runTask, 20);
  assert.equal(calls.length, 2);
  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'всё хорошо');
});

test('повторы берутся из профиля: fast даёт один повтор, а не два', async () => {
  const { fetchImpl, calls } = routerFetch([
    ['chat/completions', llmSequence([jsonResponse(500, {}), jsonResponse(500, {}), llmReply('не должен дойти')])],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/model fast'));

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  // Профиль fast: 1 попытка + 1 повтор = 2 вызова, дальше — вежливая ошибка.
  assert.equal(calls.length, 2);
  assert.equal(lastSent(fake).text, texts.llmError);
});

// --------------------------------------------------- B4/B5: инициатива

test('B4/B5: тик пишет initiative_log со всеми числами и отправляет инициативу', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('я тут, а ты?')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0 });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  const before = fake.sent.length;

  fake.advance(3 * tuning.time.hour);
  await bot.tick();

  const rows = await repo.getInitiativeLog(fake.adapter.db, CHAT, 10);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.decision, 'fire');
  assert.equal(row.mode, 'boredom');
  assert.equal(row.hours_silence, 3);
  assert.equal(row.base, tuning.initiative.base);
  assert.equal(row.weekday_coef, tuning.initiative.weekdayCoef.fri);
  assert.equal(row.pen_ignore, 0);
  assert.equal(row.pen_repeat, 0);
  assert.equal(row.chance, 0.3625);
  assert.equal(row.type, 'question');
  assert.equal(row.local_time, '18:00');
  assert.equal(row.weekday, 'fri');

  // Доставляем инициативу: шаги «печатает…» + текст, задача разогрева остаётся.
  await drainUntilWarmup(bot, fake);
  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'я тут, а ты?');

  assert.equal(fake.queue.length, 1);
  const warmupTask = fake.queue[0];
  assert.equal(warmupTask.name, 'warmup');
  assert.ok(warmupTask.delayMs >= tuning.initiative.warmupMinMs);
  assert.ok(warmupTask.delayMs <= tuning.initiative.warmupMaxMs);
});

test('B4: разогрев выходит, если юзер уже ответил', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('я тут, а ты?')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0 });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  fake.advance(3 * tuning.time.hour);
  await bot.tick();
  await drainUntilWarmup(bot, fake);

  const warmupTask = fake.queue.shift();
  assert.equal(warmupTask.name, 'warmup');

  // Юзер отвечает — разогрев обязан выйти.
  fake.advance(tuning.time.minute);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'я здесь'));
  const result = await bot.runTask('warmup', warmupTask.payload);
  assert.equal(result.skipped, 'user_replied');
});

test('B4: разогрев срабатывает, если ответа не было', async () => {
  const { fetchImpl, calls } = routerFetch([
    [
      'chat/completions',
      llmSequence([
        llmReply('я тут, а ты?'),
        llmReply('как твои дела?'),
        llmReply('кстати, я ещё тут'),
      ]),
    ],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0 });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  fake.advance(3 * tuning.time.hour);
  await bot.tick();
  await drainUntilWarmup(bot, fake);
  const before = fake.sent.length;

  const warmupTask = fake.queue.shift();
  await bot.runTask('warmup', warmupTask.payload);
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'кстати, я ещё тут');
  assert.equal(calls.length, 3);
});

test('B4: игнор подряд даёт штраф -0.30 в следующем тике', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('я тут, а ты?')]]);
  // mode 0 — всегда срабатывает, mode 1 — никогда.
  let mode = 0;
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => (mode === 0 ? 0 : 0.99) });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  // Первый тик: скука 3 ч, шанс 0.3625, бросок 0 -> инициатива уходит.
  fake.advance(3 * tuning.time.hour);
  await bot.tick();
  await fake.adapter.tasks.drain(bot.runTask, 20);
  let rows = await repo.getInitiativeLog(fake.adapter.db, CHAT, 10);
  assert.equal(rows[rows.length - 1].decision, 'fire');
  assert.equal((await bot.getChat(CHAT)).pending_initiatives, 1);

  // Второй тик: юзер молчит, инициатива не отвечена -> штраф 0.30.
  mode = 1;
  fake.advance(tuning.time.hour);
  await bot.tick();
  rows = await repo.getInitiativeLog(fake.adapter.db, CHAT, 10);
  const last = rows[rows.length - 1];
  assert.equal(last.decision, 'skip');
  assert.equal(last.reason, 'roll_failed');
  assert.equal(last.pen_ignore, tuning.initiative.ignorePenalty);
  // 4 часа тишины: (0.05 + 0.32) * 1.25 - 0.30 = 0.1625
  assert.ok(Math.abs(last.chance - 0.1625) < 1e-9, 'шанс ' + last.chance);
});

test('B4: инициатива без вопроса не ставит awaiting_reply — разогрев не нужен', async () => {
  const { fetchImpl } = routerFetch([
    [
      'chat/completions',
      llmSequence([llmReply('я тут'), llmReply('кстати, я подумала о тебе')]),
    ],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0 });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  fake.advance(3 * tuning.time.hour);
  await bot.tick();
  await drainUntilWarmup(bot, fake);

  const chat = await bot.getChat(CHAT);
  assert.equal(chat.awaiting_reply, 0, 'бот не задавал вопрос');
  assert.equal(chat.pending_initiatives, 1, 'игнор всё равно считается');

  const warmupTask = fake.queue.shift();
  assert.equal(warmupTask.name, 'warmup');
  const result = await bot.runTask('warmup', warmupTask.payload);
  assert.equal(result.skipped, 'not_awaiting');
});

test('B4: холодный warmth запрещает инициативу', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0 });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  await bot.updateChat(CHAT, { warmth: tuning.warmth.coldThreshold - 1 });
  fake.advance(3 * tuning.time.hour);
  await bot.tick();

  const rows = await repo.getInitiativeLog(fake.adapter.db, CHAT, 10);
  assert.equal(rows[rows.length - 1].decision, 'skip');
  assert.equal(rows[rows.length - 1].reason, 'cold');
});

test('min_gap: после отправленной инициативы следующий тик её не повторяет', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('я тут, а ты?')]]);
  let mode = 0;
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => (mode === 0 ? 0 : 0.99) });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  // Первый тик: скука, инициатива уходит.
  fake.advance(3 * tuning.time.hour);
  await bot.tick();
  await fake.adapter.tasks.drain(bot.runTask, 20);
  assert.equal((await bot.getChat(CHAT)).last_initiative_at !== null, true);

  // Через 5 минут (шаг cron) — должен сработать min_gap, а не новая инициатива.
  mode = 0;
  fake.advance(tuning.initiative.tickIntervalMinutes * tuning.time.minute);
  await bot.tick();
  const rows = await repo.getInitiativeLog(fake.adapter.db, CHAT, 10);
  const last = rows[rows.length - 1];
  assert.equal(last.reason, 'min_gap');
  assert.equal(last.decision, 'skip');

  // И через 45 минут после инициативы — снова разрешено.
  fake.advance(tuning.initiative.minGapMs);
  await bot.tick();
  const after = (await repo.getInitiativeLog(fake.adapter.db, CHAT, 10)).pop();
  assert.notEqual(after.reason, 'min_gap');
});

test('B4: дневной лимит инициатив', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0 });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  await repo.bumpUsage(fake.adapter.db, bot.dayKey(), CHAT, 'initiative', tuning.initiative.dailyLimit);
  fake.advance(3 * tuning.time.hour);
  await bot.tick();

  const rows = await repo.getInitiativeLog(fake.adapter.db, CHAT, 10);
  assert.equal(rows[rows.length - 1].reason, 'daily_limit');
});

// ------------------------------------------------------------- команды

test('команды: /help /whoami /status /model /mute /reset /persona', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/help'));
  assert.equal(lastSent(fake).text, texts.help);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/whoami'));
  assert.ok(lastSent(fake).text.includes(OWNER));

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/status'));
  const status = lastSent(fake).text;
  assert.ok(status.includes('процесс работает:'));
  assert.ok(status.includes('бот впервые запущен:'));
  assert.ok(status.includes('пояс: Europe/Moscow'));
  assert.ok(status.includes('профиль:'));
  assert.ok(status.includes('персона:'));
  assert.ok(status.includes('warmth:'));
  assert.ok(status.includes('последние слагаемые:'));
  assert.ok(status.includes('бюджет на сегодня:'));

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/model fast'));
  assert.equal(lastSent(fake).text, 'профиль: fast');
  assert.equal((await bot.getChat(CHAT)).model_profile, 'fast');

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/mute 30'));
  assert.equal(lastSent(fake).text, texts.muted.replace('{minutes}', '30'));
  assert.ok((await bot.getChat(CHAT)).muted_until > bot.now());

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/persona'));
  assert.ok(lastSent(fake).text.includes('персона:'));

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/persona set masha system ты маша'));
  assert.ok(lastSent(fake).text.includes('обновлено'));
  const masha = await bot.loadPersona('masha');
  assert.equal(masha.system, 'ты маша');

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/persona use masha'));
  assert.equal((await bot.getChat(CHAT)).persona, 'masha');

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  assert.ok((await repo.countMessages(fake.adapter.db, CHAT)) > 0);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/reset'));
  assert.equal(lastSent(fake).text, texts.resetDone);
  assert.equal(await repo.countMessages(fake.adapter.db, CHAT), 0);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/такой-команды-нет'));
  assert.equal(lastSent(fake).text, texts.unknownCommand);
});

test('неизвестный пояс: предупреждение при старте и строка в /status', async () => {
  const { bot, fake, logs } = createTestBot({
    fetch: routerFetch([['chat/completions', () => llmReply('ок')]]).fetchImpl,
    timeZone: 'Mars/Olympus',
  });
  await bindOwner(bot);

  assert.ok(logs.some((line) => line.includes('timezone_unknown')));

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/status'));
  assert.ok(lastSent(fake).text.includes('НЕ РАСПОЗНАН'));
});

test('неизвестный профиль в персоне: предупреждение и откат на профиль по умолчанию', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake, logs } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/persona set masha model_profile нет-такого'));
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/persona use masha'));
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  assert.ok(logs.some((line) => line.includes('profile_unknown')), 'нет предупреждения');
  const llmCall = calls.find((call) => call.url.includes('chat/completions'));
  assert.equal(llmCall.body.model, providers.profiles[providers.default].model);
});

test('команда /initiative показывает числа последних решений', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0.99 });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  fake.advance(3 * tuning.time.hour);
  await bot.tick();

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/initiative 5'));
  const text = lastSent(fake).text;
  assert.ok(text.includes('тишина'));
  assert.ok(text.includes('база'));
  assert.ok(text.includes('штрафы: игнор'));
  assert.ok(text.includes('шанс'));
  assert.ok(text.includes('skip'));
});

test('/heartbeat now запускает инициативу вручную', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('привет, как ты?')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl, random: () => 0 });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/heartbeat now'));
  // Доставляем инициативу, но не запускаем разогрев.
  await drainUntilWarmup(bot, fake);

  const rows = await repo.getInitiativeLog(fake.adapter.db, CHAT, 10);
  assert.equal(rows[rows.length - 1].reason, 'forced');
  assert.equal(fake.sent.slice(before).length, 2); // отчёт + само сообщение
});

// ------------------------------------------------------------- B7: медиа

test('B7: голосовое -> расшифровка -> обычный ответ', async () => {
  const { fetchImpl, calls } = routerFetch([
    ['audio/transcriptions', () => jsonResponse(200, { text: 'привет из голоса' })],
    ['chat/completions', () => llmReply('слышу тебя')],
  ]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { v1: { bytes: new Uint8Array([1, 2, 3]), base64: 'AQID', mime: 'audio/ogg' } },
  });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: Number(OWNER) },
      chat: { id: Number(CHAT), type: 'private' },
      date: 0,
      voice: { file_id: 'v1', mime_type: 'audio/ogg' },
    },
  });
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const replies = fake.sent.slice(before);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'слышу тебя');
  const llmCall = calls.find((call) => call.url.includes('chat/completions'));
  const messages = llmCall.body.messages;
  assert.equal(messages[messages.length - 1].content, 'привет из голоса');
});

test('B7: голосовое без аудио-профиля — вежливый отказ', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { v1: { bytes: new Uint8Array([1]), base64: 'AQ==', mime: 'audio/ogg' } },
  });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/model fast'));
  const before = fake.sent.length;

  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: Number(OWNER) },
      chat: { id: Number(CHAT), type: 'private' },
      date: 0,
      voice: { file_id: 'v1', mime_type: 'audio/ogg' },
    },
  });

  assert.equal(lastSent(fake).text, texts.noVoice);
  assert.equal(fake.sent.length, before + 1);
  assert.equal(calls.length, 0);
});

test('B7: фото -> base64 в сообщении для vision-профиля', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('на фото кот')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { big: { bytes: new Uint8Array([1, 2, 3]), base64: 'AQID', mime: 'image/jpeg' } },
  });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: Number(OWNER) },
      chat: { id: Number(CHAT), type: 'private' },
      date: 0,
      photo: [{ file_id: 'small' }, { file_id: 'big' }],
    },
  });
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const llmCall = calls.find((call) => call.url.includes('chat/completions'));
  const last = llmCall.body.messages[llmCall.body.messages.length - 1];
  assert.equal(last.content[1].type, 'image_url');
  assert.equal(last.content[1].image_url.url, 'data:image/jpeg;base64,AQID');
  assert.equal(fake.sent.slice(before)[0].text, 'на фото кот');
});

test('B7: фото без vision-профиля — вежливый отказ', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { big: { bytes: new Uint8Array([1]), base64: 'AQ==', mime: 'image/jpeg' } },
  });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/model fast'));

  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: Number(OWNER) },
      chat: { id: Number(CHAT), type: 'private' },
      date: 0,
      photo: [{ file_id: 'big' }],
    },
  });

  assert.equal(lastSent(fake).text, texts.noVision);
});

// ------------------------------- вложения: видео, стикеры, гифки, файлы

// Событие с вложением: photo/voice уже проверены выше, здесь остальные.
function mediaUpdate(extra) {
  return {
    update_id: 1,
    message: Object.assign(
      {
        message_id: 1,
        from: { id: Number(OWNER) },
        chat: { id: Number(CHAT), type: 'private' },
        date: 0,
      },
      extra,
    ),
  };
}

async function lastUserContent(calls) {
  const llmCall = calls.find((call) => call.url.includes('chat/completions'));
  const messages = llmCall.body.messages;
  return messages[messages.length - 1];
}

test('вложение: стикер — пометка и эмодзи уходят в текст для модели', async () => {
  const { fetchImpl, calls } = routerFetch([
    ['chat/completions', () => llmReply('хаха, классный котик')],
  ]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { s1: { bytes: new Uint8Array([1]), base64: 'AQ==', mime: 'image/webp' } },
  });
  await bindOwner(bot);

  await bot.handleUpdate(mediaUpdate({ sticker: { file_id: 's1', emoji: '🐱', is_animated: false } }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  // Статичный стикер с vision уходит картинкой + пометкой в тексте.
  const text = Array.isArray(last.content) ? last.content[0].text : last.content;
  assert.ok(text.includes('стикер'), text);
  assert.ok(text.includes('🐱'), text);
});

test('вложение: анимированный стикер — сказано, что картинку не видно', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { s1: { bytes: new Uint8Array([1]), base64: 'AQ==', mime: 'application/x-tgsticker' } },
  });
  await bindOwner(bot);

  await bot.handleUpdate(mediaUpdate({
    sticker: { file_id: 's1', emoji: '🥲', is_animated: true, is_video: false },
  }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  const text = Array.isArray(last.content) ? last.content[0].text : last.content;
  assert.ok(text.includes('анимированный'), text);
});

test('вложение: гифка и видео — превью уходит как картинка vision', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('смешно')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { p1: { bytes: new Uint8Array([9]), base64: 'CQ==', mime: 'image/jpeg' } },
  });
  await bindOwner(bot);

  await bot.handleUpdate(mediaUpdate({ animation: { file_id: 'a1', thumbnail: [{ file_id: 'p1' }] } }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  assert.equal(Array.isArray(last.content), true, 'гифка идёт с picture');
  assert.equal(last.content[1].type, 'image_url');
  assert.equal(last.content[1].image_url.url, 'data:image/jpeg;base64,CQ==');
  assert.ok(last.content[0].text.includes('гифку'), last.content[0].text);
  assert.ok(last.content[0].text.includes('превью'), last.content[0].text);
});

test('вложение: видео с длительностью — длительность в пометке', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { p1: { bytes: new Uint8Array([9]), base64: 'CQ==', mime: 'image/jpeg' } },
  });
  await bindOwner(bot);

  await bot.handleUpdate(mediaUpdate({
    video: { file_id: 'v1', durations: 0, duration: 42, thumb: { file_id: 'p1' } },
  }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  assert.ok(last.content[0].text.includes('видео'), last.content[0].text);
  assert.ok(last.content[0].text.includes('42 с'), last.content[0].text);
});

test('вложение: документ — имя и mime в пометке, без картинки', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(mediaUpdate({
    document: { file_id: 'd1', file_name: 'отчёт.pdf', mime_type: 'application/pdf' },
  }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  assert.equal(typeof last.content, 'string');
  assert.ok(last.content.includes('отчёт.pdf'), last.content);
  assert.ok(last.content.includes('application/pdf'), last.content);
});

test('вложение: подпись к видео сохраняется рядом с пометкой', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(mediaUpdate({
    video: { file_id: 'v1', duration: 15 },
    caption: 'смотри что нашёл',
  }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  assert.ok(last.content.includes('смотри что нашёл'), last.content);
  assert.ok(last.content.includes('видео'), last.content);
});

test('вложение: фото без vision — по-прежнему вежливый отказ', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { big: { bytes: new Uint8Array([1]), base64: 'AQ==', mime: 'image/jpeg' } },
  });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/model fast'));

  await bot.handleUpdate(mediaUpdate({ photo: [{ file_id: 'big' }] }));

  assert.equal(lastSent(fake).text, texts.noVision);
  assert.equal(calls.length, 0);
});

test('вложение: sticker без vision-профиля — отвечает по пометке, а не молчит', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { s1: { bytes: new Uint8Array([1]), base64: 'AQ==', mime: 'image/webp' } },
  });
  await bindOwner(bot);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/model fast'));

  await bot.handleUpdate(mediaUpdate({ sticker: { file_id: 's1', emoji: '🙂' } }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  assert.equal(typeof last.content, 'string');
  assert.ok(last.content.includes('стикер'), last.content);
});

// ------------------------------------------------------- доступ для других

const GUEST = '555';

test('доступ: разрешённый пользователь общается как владелец', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('привет, гость')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access add ' + GUEST));
  assert.ok(lastSent(fake).text.includes(GUEST));

  // Гость пишет в СВОЙ личный чат (id 555).
  await bot.handleUpdate(messageUpdate(GUEST, GUEST, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 40);

  const replies = fake.sent.filter((item) => item.chatId === GUEST);
  assert.ok(replies.length > 0, 'гость получил ответ');
  assert.equal(replies[replies.length - 1].text, 'привет, гость');
});

test('доступ: посторонний по-прежнему получает один вежливый отказ', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);
  const before = fake.sent.length;

  await bot.handleUpdate(messageUpdate('900', '900', 'привет'));

  assert.equal(fake.sent.length, before + 1);
  assert.equal(lastSent(fake).text, texts.refusal);
});

test('доступ: посторонний может узнать свой id командой /whoami', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate('900', '900', '/whoami'));

  assert.equal(lastSent(fake).text, texts.whoamiGuest.replace('{id}', '900'));
});

test('доступ: /access list показывает, кто разрешён и кто уже писал', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access list'));
  assert.equal(lastSent(fake).text, texts.accessListEmpty);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access add ' + GUEST));
  await bot.handleUpdate(messageUpdate(GUEST, GUEST, 'я тут'));
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access list'));

  const listed = lastSent(fake).text;
  assert.ok(listed.includes(GUEST), listed);
  assert.ok(listed.includes(texts.accessStarted), listed);
});

test('доступ: /access remove закрывает доступ насовсем', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access add ' + GUEST));
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access remove ' + GUEST));
  assert.equal(lastSent(fake).text, texts.accessRevoked.replace('{id}', GUEST));

  await bot.handleUpdate(messageUpdate(GUEST, GUEST, 'привет'));

  assert.equal(lastSent(fake).text, texts.refusal);
});

test('доступ: /access и /send — только для владельца', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access add ' + GUEST));
  await bot.handleUpdate(messageUpdate(GUEST, GUEST, '/access add 901'));

  assert.equal(lastSent(fake).text, texts.onlyOwner);
  // Чужой доступ не выдан.
  assert.equal(await bot.getState('access:901'), null);
});

test('доступ: /send доставляет сообщение человеку от имени бота', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access add ' + GUEST));
  await bot.handleUpdate(messageUpdate(GUEST, GUEST, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 40);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/send ' + GUEST + ' привет от владельца'));

  const guestReplies = fake.sent.filter((item) => item.chatId === GUEST);
  assert.equal(guestReplies[guestReplies.length - 1].text, 'привет от владельца');
  assert.ok(lastSent(fake).text.includes('отправлено'), lastSent(fake).text);
});

test('доступ: /access add не работает для владельца (его права не меняются)', async () => {
  const { fetchImpl } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/access add ' + OWNER));

  assert.equal(lastSent(fake).text, texts.accessOwnerImmutable);
});

test('вложение: видео целиком уходит video_url, если модель умеет видео', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('видел')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { v1: { bytes: new Uint8Array([7, 7]), base64: 'Bwc=', mime: 'video/mp4' } },
  });
  await bindOwner(bot);
  // Чат создаётся первым сообщением, поэтому включаем видео после него.
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'привет'));
  await fake.drainSend();
  const chat = await bot.getChat(CHAT);
  const profile = await bot.resolveProfile(chat);
  profile.video = true;

  await bot.handleUpdate(mediaUpdate({ video: { file_id: 'v1', duration: 9 } }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  assert.equal(Array.isArray(last.content), true);
  assert.equal(last.content[1].type, 'video_url');
  assert.equal(last.content[1].video_url.url, 'data:video/mp4;base64,Bwc=');
});

test('вложение: без поддержки видео модель получает превью-кадр', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { p1: { bytes: new Uint8Array([9]), base64: 'CQ==', mime: 'image/jpeg' } },
  });
  await bindOwner(bot);

  await bot.handleUpdate(mediaUpdate({ video: { file_id: 'v1', duration: 9, thumb: { file_id: 'p1' } } }));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const last = await lastUserContent(calls);
  assert.equal(Array.isArray(last.content), true);
  assert.equal(last.content[1].type, 'image_url', 'видео не поддержано — идёт кадр');
});

// ------------------------------------------------------- изоляция чатов

test('память не смешивается между чатами', async () => {
  const { fetchImpl, calls } = routerFetch([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate('100', OWNER, 'я в чате 100'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  await bot.handleUpdate(messageUpdate('200', OWNER, 'я в чате 200'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  const llmCalls = calls.filter((call) => call.url.includes('chat/completions'));
  const second = JSON.stringify(llmCalls[1].body.messages);
  assert.ok(second.includes('я в чате 200'));
  assert.ok(!second.includes('я в чате 100'));
});

// --- усиление по мутационному аудиту: /mute с неверными аргументами
test('/mute с неверным аргументом не меняет состояние', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  // Сначала валидный mute.
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, '/mute 30'));
  const validUntil = (await bot.getChat(CHAT)).muted_until;
  assert.ok(validUntil > bot.now());

  // Теперь неверные: состояние не должно измениться.
  for (const bad of ['-1', 'abc', '0', 'Infinity', '']) {
    const cmd = bad === '' ? '/mute' : '/mute ' + bad;
    await bot.handleUpdate(messageUpdate(CHAT, OWNER, cmd));
    const after = (await bot.getChat(CHAT)).muted_until;
    assert.equal(after, validUntil, 'команда ' + cmd + ' не должна менять muted_until');
  }
});

test('история подставляется в правильном порядке (от старых к новым)', async () => {
  const prompts = [];
  let n = 0;
  const { fetchImpl } = routerFetchFactory([
    ['chat/completions', (url, init) => {
      prompts.push(JSON.parse(init.body).messages);
      n += 1;
      return llmReply('reply' + n);
    }],
  ]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  await bindOwner(bot);

  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'first'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'second'));
  await fake.adapter.tasks.drain(bot.runTask, 20);
  await bot.handleUpdate(messageUpdate(CHAT, OWNER, 'third'));
  await fake.adapter.tasks.drain(bot.runTask, 20);

  // В третьем запросе история должна идти: first, reply1, second, reply2, third.
  const third = prompts[2];
  const contents = third.filter((m) => m.role !== 'system').map((m) => m.content);
  assert.deepEqual(contents, ['first', 'reply1', 'second', 'reply2', 'third']);
});
