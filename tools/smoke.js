// Локальная проверка без сети: поднимает бота на настоящей БД, таймерах и kv,
// прогоняет диалог и печатает RSS процесса.
// Запуск: node tools/smoke.js
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../adapters/node/db.js';
import { createKv } from '../adapters/node/kv.js';
import { createTasks } from '../adapters/node/tasks.js';
import { createLogger } from '../core/log.js';
import { createBot } from '../core/pipeline.js';
import { messageUpdate } from './fake-adapter.js';
import { tuning } from '../config/config.js';

const MB = 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), 'tgbot-smoke-'));
const log = createLogger((line) => {
  console.log(line);
});

const db = createDb(join(dir, 'bot.sqlite'));
const now = () => Date.now();
const kv = createKv(db, now);
const tasks = createTasks(log);

const sent = [];
const api = {
  async sendMessage(chatId, text) {
    sent.push(text);
    return { ok: true };
  },
  async sendChatAction() {
    return { ok: true };
  },
  async getFileContent() {
    return { ok: false, error: { status: 404, description: 'нет файла' } };
  },
};

// Фейковый LLM: без сети и без ключей.
const fetchImpl = async (url) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  async json() {
    return { choices: [{ message: { content: 'привет|||как дела?|||я тут' } }] };
  },
  async text() {
    return JSON.stringify({ choices: [{ message: { content: 'привет|||как дела?|||я тут' } }] });
  },
});

const bot = createBot({
  adapter: { api, db, fetch: fetchImpl, kv, tasks, now },
  getSecret: () => 'smoke-key',
  log,
  random: Math.random,
  randomBytes: (count) => new Uint8Array(count).fill(3),
});

tasks.setHandler(bot.runTask);

function rss() {
  return (process.memoryUsage().rss / MB).toFixed(1);
}

const boot = await bot.boot();
console.log('RSS после старта: ' + rss() + ' МБ');
console.log('код привязки: ' + boot.code);

await bot.handleUpdate(messageUpdate('100', '777', '/bind ' + boot.code));
await bot.handleUpdate(messageUpdate('100', '777', 'привет'));
await bot.handleUpdate(messageUpdate('100', '777', 'как ты'));
await bot.handleUpdate(messageUpdate('100', '777', 'что делаешь'));

// Ждём реальные задержки: debounce + паузы перед кусками.
const waitMs = tuning.glue.debounceMs + tuning.reply.typingMaxMs * 3 + tuning.time.second;
await new Promise((resolve) => {
  setTimeout(resolve, waitMs);
});

await bot.handleUpdate(messageUpdate('100', '777', '/status'));
console.log('отправлено сообщений: ' + sent.length);
console.log('RSS после диалога: ' + rss() + ' МБ');

const peak = Number(rss());
console.log('лимит 80 МБ: ' + (peak <= 80 ? 'в пределах' : 'ПРЕВЫШЕН'));
console.log('последние сообщения: ' + JSON.stringify(sent.slice(-2)));

tasks.stop();
db.close();
rmSync(dir, { recursive: true, force: true });
