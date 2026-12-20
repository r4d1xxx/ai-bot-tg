// Тестовый стенд: настоящая БД в памяти + фейковые api / fetch / задачи.
// Используется тестами и tools/smoke.js. Сеть не нужна.
import { createDb } from '../adapters/node/db.js';
import { createKv } from '../adapters/node/kv.js';
import { createLogger } from '../core/log.js';
import { createBot } from '../core/pipeline.js';

export function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async json() {
      return data;
    },
    async text() {
      return JSON.stringify(data);
    },
  };
}

export function textResponse(status, text) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async json() {
      return JSON.parse(text);
    },
    async text() {
      return text;
    },
  };
}

// Очередь ответов: на каждый вызов fetch берётся следующий элемент.
export function queueFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const raw = init && init.body ? init.body : null;
    calls.push({
      url,
      init,
      body: typeof raw === 'string' ? JSON.parse(raw) : null,
      rawBody: raw,
    });
    const next = responses.shift();
    if (next === undefined) {
      throw new Error('нет подготовленного ответа для ' + url);
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  };
  return { fetchImpl, calls };
}

// Роутер fetch: обработчик выбирается по фрагменту URL.
export function routerFetchFactory(handlers) {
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

// Ответ LLM в формате OpenAI.
export function llmReply(content) {
  return jsonResponse(200, { choices: [{ message: { content } }] });
}

export function createFakeAdapter(options) {
  const opts = options === undefined ? {} : options;
  const db = createDb(':memory:');
  let clock = opts.startAt === undefined ? Date.parse('2026-12-11T12:00:00Z') : opts.startAt;
  const now = () => clock;
  const kv = createKv(db, now);

  const sent = [];
  const actions = [];
  const reactions = [];
  const edits = [];
  const files = opts.files === undefined ? {} : opts.files;

  const api = {
    async sendMessage(chatId, text, extra) {
      const messageId = sent.length + 1;
      sent.push({ chatId, text, messageId, parseMode: extra && extra.parseMode ? extra.parseMode : null });
      if (opts.sendFails) {
        return { ok: false, error: { status: 400, description: opts.sendFails } };
      }
      return { ok: true, messageId };
    },
    async sendChatAction(chatId, action) {
      actions.push({ chatId, action });
      return { ok: true };
    },
    async setMessageReaction(chatId, messageId, emoji) {
      reactions.push({ chatId, messageId, emoji });
      if (opts.reactionFails) {
        return { ok: false, error: { status: 400, description: opts.reactionFails } };
      }
      return { ok: true };
    },
    // Правка: у фейка у сообщения есть id, чтобы тест мог увидеть «изменено».
    async editMessageText(chatId, messageId, text) {
      const target = sent.find((item) => item.messageId === messageId);
      if (!target) {
        return { ok: false, error: { status: 400, description: 'message to edit not found' } };
      }
      target.text = text;
      edits.push({ chatId, messageId, text });
      return { ok: true };
    },
    async getFileContent(fileId) {
      const file = files[fileId];
      if (!file) {
        return { ok: false, error: { status: 404, description: 'файл не найден' } };
      }
      return { ok: true, bytes: file.bytes, base64: file.base64, mime: file.mime };
    },
  };

  const queue = [];
  let handler = null;
  const tasks = {
    queue,
    setHandler(fn) {
      handler = fn;
    },
    handler: () => handler,
    async enqueue(name, payload, o) {
      queue.push({ name, payload, delayMs: o && o.delayMs ? o.delayMs : 0 });
    },
    // Выполняет накопленные задачи по очереди (задержки не ждём — они записаны).
    async drain(runTask, maxSteps) {
      let steps = 0;
      while (queue.length > 0 && steps < maxSteps) {
        const task = queue.shift();
        await runTask(task.name, task.payload);
        steps += 1;
      }
      return steps;
    },
  };

  return {
    adapter: { api, db, fetch: opts.fetch, kv, tasks, now },
    sent,
    actions,
    reactions,
    edits,
    queue,
    files,
    advance(ms) {
      clock += ms;
    },
    setClock(value) {
      clock = value;
    },
    clock: () => clock,
    close() {
      db.close();
    },
  };
}

export function createTestBot(options) {
  const opts = options === undefined ? {} : options;
  const fake = createFakeAdapter({
    fetch: opts.fetch,
    startAt: opts.startAt,
    files: opts.files,
    sendFails: opts.sendFails,
  });
  const logs = [];
  const bot = createBot({
    adapter: fake.adapter,
    getSecret: opts.getSecret === undefined ? (name) => 'test-' + name : opts.getSecret,
    log: createLogger((line) => {
      logs.push(line);
    }),
    random: opts.random === undefined ? () => 0.5 : opts.random,
    randomBytes: opts.randomBytes === undefined ? (count) => new Uint8Array(count).fill(7) : opts.randomBytes,
    timeZone: opts.timeZone,
    hooks: opts.hooks,
  });
  // Выполняет только задачи отправки (send-chunk), не трогая конвейер.
  async function drainSend(maxSteps) {
    const budget = maxSteps === undefined ? 400 : maxSteps;
    let steps = 0;
    while (steps < budget && fake.queue.length > 0 && fake.queue[0].name === 'send-chunk') {
      const task = fake.queue.shift();
      await bot.runTask(task.name, task.payload);
      steps += 1;
    }
    return steps;
  }
  fake.drainSend = drainSend;

  return {
    bot,
    fake,
    logs,
    drain(maxSteps) {
      return fake.adapter.tasks.drain(bot.runTask, maxSteps);
    },
    drainSend,
  };
}

// Сборка сообщения Telegram для тестов.
export function messageUpdate(chatId, userId, text, extra) {
  return {
    update_id: 1,
    message: Object.assign(
      {
        message_id: 1,
        from: { id: Number(userId), is_bot: false },
        chat: { id: Number(chatId), type: 'private' },
        date: 0,
        text,
      },
      extra === undefined ? {} : extra,
    ),
  };
}
