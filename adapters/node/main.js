// Локальный запуск: node adapters/node/main.js
import { randomBytes } from 'node:crypto';
import {
  writeFileSync,
  mkdirSync,
  chmodSync,
  rmSync,
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeAdapter } from './index.js';
import { loadEnv, createSecretGetter } from './env.js';
import { startPolling } from './polling.js';
import { installTickSchedule } from './ticker.js';
import {
  createShutdown,
  registerSignalHandlers,
  handlePollResult,
  applyPollDecision,
} from './lifecycle.js';
import { createLogger } from '../../core/log.js';
import { assertConfig } from '../../core/config-validate.js';
import { createBot } from '../../core/pipeline.js';
import { parsePersonaMarkdown } from '../../core/persona.js';
import { paths, tuning, config, providers } from '../../config/config.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = loadEnv(join(root, '.env'));

// Свой OpenAI-совместимый провайдер можно задать прямо в .env, без правки кода.
// Пустые значения = использовать то, что прописано в config/providers.
function applyEnvOverrides(configObject, e) {
  const base = configObject.providers.profiles.default === undefined
    ? configObject.providers.default
    : configObject.providers.profiles.default;
  const profileName = configObject.providers.default;
  const profile = configObject.providers.profiles[profileName];
  if (!profile) {
    return;
  }
  if (typeof e.LLM_BASE_URL === 'string' && e.LLM_BASE_URL.length > 0) {
    profile.base_url = e.LLM_BASE_URL.replace(/\/+$/, '');
  }
  if (typeof e.LLM_MODEL === 'string' && e.LLM_MODEL.length > 0) {
    profile.model = e.LLM_MODEL;
  }
  if (typeof e.LLM_MAX_TOKENS === 'string' && e.LLM_MAX_TOKENS.length > 0) {
    const value = Number(e.LLM_MAX_TOKENS);
    if (Number.isFinite(value) && value > 0) {
      profile.max_tokens = Math.floor(value);
    }
  }
  if (typeof e.LLM_TEMPERATURE === 'string' && e.LLM_TEMPERATURE.length > 0) {
    const value = Number(e.LLM_TEMPERATURE);
    if (Number.isFinite(value)) {
      profile.temperature = value;
    }
  }
  if (typeof e.LLM_TIMEOUT_MS === 'string' && e.LLM_TIMEOUT_MS.length > 0) {
    const value = Number(e.LLM_TIMEOUT_MS);
    if (Number.isFinite(value) && value > 0) {
      profile.timeout = Math.floor(value);
    }
  }
  // Модели без поддержки картинок/голоса: выключаем, чтобы не обещать лишнего.
  if (typeof e.LLM_VISION === 'string') {
    profile.vision = e.LLM_VISION !== 'false' && e.LLM_VISION !== '0';
  }
  if (typeof e.LLM_AUDIO === 'string') {
    profile.audio = e.LLM_AUDIO !== 'false' && e.LLM_AUDIO !== '0';
  }
  // Понимает ли модель видео целиком (video_url). У большинства нет.
  if (typeof e.LLM_VIDEO === 'string') {
    profile.video = e.LLM_VIDEO !== 'false' && e.LLM_VIDEO !== '0';
  }
  if (typeof e.LLM_SYSTEM_ROLE === 'string' && e.LLM_SYSTEM_ROLE.length > 0) {
    profile.system_role = e.LLM_SYSTEM_ROLE !== 'false' && e.LLM_SYSTEM_ROLE !== '0';
  }
  void base;
}

applyEnvOverrides(config, env);

// Конфиг проверяем первым делом: понятный список проблем вместо трейсбека.
try {
  assertConfig(config);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const token = env.BOT_TOKEN;
if (!token) {
  console.error('Нет BOT_TOKEN. Скопируй .env.example в .env и впиши токен.');
  process.exit(1);
}

const log = createLogger((line) => {
  console.log(line);
});

// data/ — только владелец (700), файлы внутри — 600.
// umask действует на всё, что процесс создаст дальше: БД, WAL, код привязки.
process.umask(tuning.tech.umask);
const dataDir = join(root, dirname(paths.dbFile));
mkdirSync(dataDir, { recursive: true, mode: tuning.tech.dirMode });
// mkdirSync не меняет права уже существующего каталога — доводим руками.
chmodSync(dataDir, tuning.tech.dirMode);

const { adapter, tasks, close } = createNodeAdapter({
  dbFile: join(root, paths.dbFile),
  token,
  log,
  onMigrate: (added) => {
    log.info('db_migrated', { columns: added });
  },
});
const getSecret = createSecretGetter(env);
const bindFile = join(root, paths.bindCodeFile);

const bot = createBot({
  adapter,
  getSecret,
  log,
  random: Math.random,
  randomBytes: (count) => new Uint8Array(randomBytes(count)),
  timeZone: env.BOT_TIMEZONE === undefined ? undefined : env.BOT_TIMEZONE,
  hooks: {
    // S1 — код привязки: в консоль и в data/bind_code.txt с правами 600.
    async onBindCode(code) {
      mkdirSync(dirname(bindFile), { recursive: true, mode: tuning.tech.dirMode });
      writeFileSync(bindFile, code + '\n', { mode: tuning.bind.fileMode });
      // writeFileSync не меняет права существующего файла — доводим явно.
      chmodSync(bindFile, tuning.bind.fileMode);
      console.log('==================================================');
      console.log('КОД ПРИВЯЗКИ ВЛАДЕЛЬЦА: ' + code);
      console.log('Отправь боту: /bind ' + code);
      console.log('Файл: ' + bindFile);
      console.log('==================================================');
    },
    // После успешной привязки код удаляется.
    async onBound() {
      if (existsSync(bindFile)) {
        rmSync(bindFile);
      }
    },
  },
});

// Локально personas/*.md — источник по умолчанию: заполняем БД ДО boot(),
// чтобы встроенная персона из конфига не заняла место раньше файла.
const personasDir = join(root, paths.personasDir);
if (existsSync(personasDir)) {
  for (const file of readdirSync(personasDir)) {
    if (!file.endsWith('.md')) {
      continue;
    }
    const name = file.slice(0, -'.md'.length);
    if ((await bot.loadPersona(name)) !== null) {
      continue;
    }
    const persona = parsePersonaMarkdown(readFileSync(join(personasDir, file), 'utf8'), name);
    await bot.savePersona(persona);
    log.info('persona_seeded', { name });
  }
}

try {
  await bot.boot();
} catch (err) {
  console.error(err.name === 'ConfigError' ? err.message : 'Ошибка запуска: ' + err.message);
  process.exit(1);
}

// P0: периодические тики инициативы. Локально их ставит ticker,
// на tgcloud тот же runTask('tick') придёт из schedules.
const { ticker } = await installTickSchedule({ bot, tasks, log });

// Восстановление после рестарта: недообработанные сообщения и незавершённые
// LLM-шаги не должны потеряться из-за того, что задачи жили в памяти.
const recovered = await bot.recover();
if (recovered.pending > 0 || recovered.llm > 0) {
  log.info('recovered', recovered);
}

// Корректная остановка: SIGINT (Ctrl+C) и SIGTERM (systemd, docker stop).
const pollingAbort = new AbortController();
// Промис, который завершится, когда цикл опроса действительно вышел.
// Без него process.exit мог опередить polling_stopped, и порядок логов
// (а значит и порядок реальных действий) был не гарантирован.
let pollingDone = null;
const shutdown = createShutdown({
  log,
  steps: [
    // 1) перестать принимать новые обновления и ДОЖДАТЬСЯ выхода цикла
    async () => {
      pollingAbort.abort();
      if (pollingDone !== null) {
        await pollingDone;
      }
    },
    // 2) запретить постановку новых тиков
    async () => {
      ticker.stop();
    },
    // 3) погасить отложенные задачи
    async () => {
      tasks.stop();
    },
    // 4) дождаться задач, которые уже выполняются
    async () => {
      await tasks.idle();
    },
    // 5) закрыть БД
    async () => {
      close();
    },
  ],
  stepTimeoutMs: tuning.tech.shutdownStepTimeoutMs,
  exit: (code) => {
    process.exit(code);
  },
});
registerSignalHandlers({ processLike: process, shutdown, log });

log.info('started', {
  db: paths.dbFile,
  timezone: bot.timeZone,
  tick_every_min: tuning.initiative.tickIntervalMinutes,
});
const polling = startPolling({
  fetch: adapter.fetch,
  token,
  onUpdate: bot.handleUpdate,
  log,
  signal: pollingAbort.signal,
  kv: adapter.kv,
});
pollingDone = polling;

// Цикл опроса возвращается в двух случаях: штатная остановка по сигналу
// (stopped) и фатальная ошибка вроде 401 (fatal). Во втором случае бот
// не может принимать сообщения — молча работать дальше нельзя.
const pollResult = await polling;
const decision = handlePollResult(pollResult);
// applyPollDecision печатает сообщение и только потом останавливает бота.
await applyPollDecision(decision, {
  shutdown,
  print: (message) => console.error(message),
  log,
});
