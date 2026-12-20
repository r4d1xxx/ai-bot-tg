// Оркестратор бота. Единственное место, где встречаются core-логика и адаптер.
// Адаптер — ровно { api, db, fetch, kv, tasks, now }. Core не знает ни про Node,
// ни про Telegram API: он только вызывает методы этого интерфейса.
//
// Конвейер ответа (устойчив к тому, что на tgcloud нет таймеров и задачи
// нельзя отменить):
//   сообщение -> pending=1 в БД + gen++ в kv + задача flush (задержка)
//   flush     -> читает pending, собирает контекст, зовёт LLM
//   llm-retry -> повтор с backoff ИЛИ продолжение после поиска
//   send-chunk-> typing -> пауза -> отправка куска -> следующий кусок
//   warmup    -> второе сообщение с проверкой «юзер уже ответил?»
import {
  tuning,
  texts,
  search as searchConfig,
  tasks as taskNames,
  providers,
  personas as personaConfig,
  initiativeTypes,
  timeZone as defaultTimeZone,
  config,
} from '../config/config.js';
import { normalizeUpdate, attachmentNote } from './update.js';
import { utf8Text } from './bytes.js';
import { decodeBase64 } from '../adapters/shared/base64.js';
import { parseCommand, splitReplies, extractSearchTag, stripSearchTags, hasSearchTag, extractReactTag, makeTypo, extractFactTags } from './parse.js';
import { chunkText, typingDelayMs, sendChunkWithFallback, sendChunkForId } from './chunk.js';
import {
  currentGeneration,
  isStaleGeneration,
  nextGeneration,
  scheduleFlush,
  clampTaskDelay,
} from './generations.js';
import { toLocalParts } from './localtime.js';
import { computeWarmthUpdate, applyDecay } from './warmth.js';
import { computeInitiative, rollInitiative, pickInitiativeType, toLogRow } from './initiative.js';
import { constantTimeEqual, evaluateRateLimit, registerFailure, formatBindCode } from './bind.js';
import { createLimiter, callLlm, backoffDelayMs } from './llm.js';
import { serperSearch } from './search.js';
import { transcribeAudio, isTextMime } from './media.js';
import { buildSystemPrompt, buildMessages, buildInitiativeMessages, buildSummaryMessages } from './prompt.js';
import { describeApiError } from './log.js';
import { assertConfig } from './config-validate.js';
import { handleCommand } from './commands.js';
import { isOwner, hasAccess, canUseChat, listAccess, validUserId } from './access.js';
import { describeLinks } from './link.js';
import { listFacts, addFact } from './facts.js';
import * as repo from './db.js';

const PARSE_MODE = 'HTML';

// Команды, которые меняют настройки бота или других людей: их исполняет
// только владелец. Гостю доступны болтовня и /whoami, /help, /status.
const OWNER_ONLY_COMMANDS = [
  'access',
  'send',
  'persona',
  'heartbeat',
  'model',
  'mute',
  'reset',
];

export function createBot(options) {
  const { adapter, getSecret, random, randomBytes, log } = options;
  const { api, db, fetch, kv, tasks, now } = adapter;
  const hooks = options.hooks === undefined ? {} : options.hooks;
  const timeZone = options.timeZone === undefined ? defaultTimeZone : options.timeZone;
  const limiter = createLimiter(tuning.llm.maxConcurrent);
  let outboxCounter = 0;

  // ------------------------------------------------------------- мелкие помощники

  function localNow() {
    return toLocalParts(now(), timeZone);
  }

  // Постановка задачи с ограничением задержки (на платформе максимум сутки).
  function enqueue(name, payload, delayMs) {
    return tasks.enqueue(name, payload, { delayMs: clampTaskDelay(delayMs) });
  }

  function dayKey() {
    return localNow().dateKey;
  }

  // Картинка вложения для модели: у фото и стикера — сам файл, у видео,
  // кружка и гифки — только превью (кадр). Без vision-профиля не скачиваем
  // ничего: модель всё равно не увидит, а трафик и память потратим.
  // Возвращает { mime, base64 } либо null, если картинки нет.
  async function loadVisionImage(ev, profile, chatId) {
    if (!profile.vision) {
      return null;
    }
    // Превью меньше полного файла: для видео, гифки и анимированного стикера
    // берём именно его. Анимированный стикер (.tgs/.webm) картинкой не читается.
    const animatedSticker = ev.kind === 'sticker' && ev.meta !== undefined && ev.meta.animated === true;
    const usePreview = ev.kind === 'video' || ev.kind === 'video_note'
      || ev.kind === 'animation' || animatedSticker;
    const fileId = usePreview
      ? (ev.meta && typeof ev.meta.thumbFileId === 'string' ? ev.meta.thumbFileId : null)
      : ev.fileId;
    if (fileId === null || fileId === undefined) {
      return null;
    }
    const maxBytes = usePreview ? tuning.media.thumbMaxBytes : tuning.media.photoMaxBytes;
    const file = await api.getFileContent(fileId, { maxBytes });
    if (!file.ok) {
      log.error('media_download_failed', describeApiError(file.error), {
        chat_id: chatId,
        kind: ev.kind,
      });
      return null;
    }
    if (typeof file.base64 !== 'string' || file.base64.length === 0) {
      return null;
    }
    return {
      mime: file.mime === undefined || file.mime === null ? 'image/jpeg' : file.mime,
      base64: file.base64,
    };
  }

  // Текст присланного документа для модели. Только «plain» mime и
  // небольшой размер: остальное остаётся пометкой с именем.
  async function readDocumentText(ev, chatId) {
    const meta = ev.meta === undefined ? {} : ev.meta;
    const name = typeof meta.fileName === 'string' && meta.fileName.length > 0
      ? meta.fileName
      : texts.mediaNote.noName;
    const mime = ev.mime === null || ev.mime === undefined ? '' : ev.mime;
    const base = { name, mime: mime.length > 0 ? texts.mediaNote.mime.replace('{mime}', mime) : '' };
    const readable = ev.fileId !== null && isTextMime(ev.mime);
    if (!readable) {
      return texts.mediaNote.document.replace('{name}', base.name).replace('{mime}', base.mime);
    }
    const file = await api.getFileContent(ev.fileId, { maxBytes: tuning.media.documentMaxBytes });
    if (!file.ok || typeof file.base64 !== 'string') {
      log.warn('document_read_failed', { chat_id: chatId, status: file.error && file.error.status });
      return texts.mediaNote.documentFailed.replace('{name}', base.name).replace('{mime}', base.mime);
    }
    const raw = utf8Text(decodeBase64(file.base64));
    const limit = tuning.media.documentMaxChars;
    const body = raw.length > limit
      ? raw.slice(0, limit) + '\n' + texts.mediaNote.documentTruncated.replace('{chars}', String(limit))
      : raw;
    return texts.mediaNote.documentRead.replace('{name}', base.name).replace('{mime}', base.mime)
      + '\n' + body;
  }

  async function sendNotice(chatId, text) {
    const result = await api.sendMessage(chatId, text, {});
    if (!result.ok) {
      log.error('notice_failed', describeApiError(result.error), { chat_id: chatId });
    }
    return { notice: true, ok: result.ok };
  }

  async function sendChatNotice(chatId, text) {
    if (!(await canUseChat(db, chatId))) {
      return { skipped: 'access' };
    }
    return sendNotice(chatId, text);
  }

  async function cancelChatWork(chatId) {
    await nextGeneration(kv, chatId);
    await repo.deleteState(db, 'pending_llm:' + chatId);
    await repo.deleteState(db, 'outbox:' + chatId);
    await repo.setState(db, 'cancelled_at:' + chatId, now());
    await db.run('UPDATE messages SET pending = 0 WHERE chat_id = ? AND pending = 1', [String(chatId)]);
    await updateChat(chatId, { awaiting_reply: 0, pending_initiatives: 0 });
  }

  async function manageAccess(ev, cmd) {
    const sub = cmd.args[0];
    const id = cmd.args[1];
    if (sub === 'list' && cmd.args.length === 1) {
      const ids = await listAccess(db);
      const lines = [];
      for (const userId of ids) {
        const started = await repo.getState(db, 'private_started:' + userId);
        lines.push(userId + (started ? texts.accessStarted : texts.accessNotStarted));
      }
      const text = lines.length === 0 ? texts.accessListEmpty : texts.accessListHead + lines.join('\n');
      for (const chunk of chunkText(text, tuning.reply.maxChunkChars)) {
        await sendNotice(ev.chatId, chunk);
      }
      return { access: 'list' };
    }
    if ((sub !== 'add' && sub !== 'remove') || cmd.args.length !== 1 + 1 || !validUserId(id)) {
      return sendNotice(ev.chatId, texts.accessHelp);
    }
    if (await isOwner(db, id)) {
      return sendNotice(ev.chatId, texts.accessOwnerImmutable);
    }
    if (sub === 'add') {
      await repo.setState(db, 'access:' + id, true);
      return sendNotice(ev.chatId, texts.accessGranted.replace('{id}', id));
    }
    await repo.deleteState(db, 'access:' + id);
    await cancelChatWork(id);
    return sendNotice(ev.chatId, texts.accessRevoked.replace('{id}', id));
  }

  async function sendAsBot(ev) {
    const match = ev.text.match(/^\/send(?:@\w+)?\s+([1-9]\d*)\s+([\s\S]+)$/i);
    if (!match || !validUserId(match[1]) || match[1 + 1].trim().length === 0) {
      return sendNotice(ev.chatId, texts.sendHelp);
    }
    const id = match[1];
    const text = match[1 + 1];
    if ((await repo.getState(db, 'access:' + id)) !== true) {
      return sendNotice(ev.chatId, texts.accessHelp);
    }
    if (!(await repo.getState(db, 'private_started:' + id)) || !(await getChat(id))) {
      return sendNotice(ev.chatId, texts.sendNotStarted);
    }
    await cancelChatWork(id);
    const chunks = chunkText(text, tuning.reply.maxChunkChars);
    let delivered = 0;
    let error = null;
    for (const chunk of chunks) {
      if (!(await canUseChat(db, id))) {
        error = 'доступ отозван';
        break;
      }
      const result = await sendChunkWithFallback(api, id, chunk, null);
      if (!result.ok) {
        error = result.error;
        break;
      }
      delivered += 1;
      await repo.addMessage(db, {
        chat_id: id, role: 'assistant', content: chunk, kind: 'text', pending: 0, created_at: now(),
      });
      await updateChat(id, { last_bot_message_at: now(), awaiting_reply: chunk.trim().endsWith('?') ? 1 : 0 });
    }
    if (error !== null) {
      log.error('manual_send_failed', error, { chat_id: id, delivered });
      const partial = texts.sendPartial
        .replace('{sent}', String(delivered))
        .replace('{total}', String(chunks.length))
        .replace('{error}', String(error));
      return sendNotice(ev.chatId, partial);
    }
    return sendNotice(
      ev.chatId,
      texts.sendDone.replace('{id}', id).replace('{parts}', String(delivered)),
    );
  }

  // /reset: гасим текущую работу и чистим память.
  async function resetChat(chatId) {
    await cancelChatWork(chatId);
    await repo.clearChat(db, chatId);
  }

  async function getChat(chatId) {
    return repo.getChat(db, chatId);
  }

  async function updateChat(chatId, patch) {
    return repo.updateChat(db, chatId, patch);
  }

  async function getState(key) {
    return repo.getState(db, key);
  }

  async function setState(key, value) {
    return repo.setState(db, key, value);
  }

  async function bumpUsage(kind, chatId, count) {
    return repo.bumpUsage(db, dayKey(), chatId, kind, count);
  }

  // ------------------------------------------------------------------ персоны

  async function loadPersona(name) {
    return repo.getState(db, 'persona:' + name);
  }

  async function savePersona(persona) {
    return repo.setState(db, 'persona:' + persona.name, persona);
  }

  async function listPersonas() {
    const keys = await repo.listStateKeysByPrefix(db, 'persona:');
    const names = [];
    for (const key of keys) {
      names.push(key.slice('persona:'.length));
    }
    for (const name of Object.keys(personaConfig.seed)) {
      if (names.indexOf(name) < 0) {
        names.push(name);
      }
    }
    return names;
  }

  async function resolvePersona(chat) {
    const name = chat.persona === null || chat.persona === undefined ? personaConfig.default : chat.persona;
    const stored = await loadPersona(name);
    if (stored) {
      return stored;
    }
    if (personaConfig.seed[name]) {
      return personaConfig.seed[name];
    }
    if (personaConfig.seed[personaConfig.default]) {
      return personaConfig.seed[personaConfig.default];
    }
    // Крайний случай: берём первую персону из конфига, чтобы не падать.
    const names = Object.keys(personaConfig.seed);
    return personaConfig.seed[names[0]];
  }

  async function resolveProfile(chat) {
    const persona = await resolvePersona(chat);
    let name = chat.model_profile;
    if (name === null || name === undefined || name === '') {
      name = persona.model_profile;
    }
    if (!providers.profiles[name]) {
      // Молча подменять модель нельзя: пишем предупреждение.
      log.warn('profile_unknown', { requested: name, fallback: providers.default });
      name = providers.default;
    }
    return providers.profiles[name];
  }

  async function heartbeatPrompt(chat) {
    const persona = await resolvePersona(chat);
    return persona.heartbeat;
  }

  // local можно передать готовым: в tick() он один на все чаты.
  // Есть ли ключ поиска: без него бот не должен просить модель искать.
  function searchAvailable() {
    return getSecret(searchConfig.apiKeyEnv) !== undefined;
  }

  // Сколько прошло с последнего сообщения юзера — для промпта инициативы.
  // null, если сообщений ещё не было: тогда «тишины» не существует.
  function silenceMs(chat, at) {
    if (chat.last_user_message_at === null || chat.last_user_message_at === undefined) {
      return null;
    }
    return Math.max(0, at - chat.last_user_message_at);
  }

  async function buildSystem(chat, searchEnabled, local) {
    const persona = await resolvePersona(chat);
    return buildSystemPrompt({
      persona,
      warmth: chat.warmth,
      local: local === undefined ? localNow() : local,
      searchEnabled,
    });
  }

  // ------------------------------------------------------------------- запуск

  // Первый старт: код привязки, сид персон, метка аптайма.
  async function boot() {
    // Конфиг проверяем до любой работы с БД: понятная ошибка вместо трейсбека.
    assertConfig(config);
    if (localNow().fallback) {
      log.warn('timezone_unknown', { timeZone, fallback: 'UTC' });
    }
    // started_at — время первого запуска бота за всю историю БД.
    if ((await repo.getState(db, 'started_at')) === null) {
      await repo.setState(db, 'started_at', now());
    }
    // process_started_at — время текущего запуска процесса (настоящий аптайм).
    await repo.setState(db, 'process_started_at', now());
    for (const name of Object.keys(personaConfig.seed)) {
      if ((await loadPersona(name)) === null) {
        await savePersona(personaConfig.seed[name]);
      }
    }
    const owner = await repo.getState(db, 'owner_id');
    if (owner !== null) {
      return { owner: true };
    }
    let code = await repo.getState(db, 'bind_code');
    if (code === null) {
      code = formatBindCode(randomBytes(tuning.bind.codeBytes));
      await repo.setState(db, 'bind_code', code);
    }
    if (hooks.onBindCode) {
      await hooks.onBindCode(code);
    }
    log.info('bind_code_ready', { owner: false });
    return { owner: false, code };
  }

  // Восстановление после рестарта: задачи живут только в памяти процесса,
  // поэтому после падения сообщения могли остаться pending=1 навсегда.
  // Переставляем flush для таких чатов и продолжаем незавершённый LLM-шаг.
  async function recover() {
    const chats = await repo.getPendingChatIds(db);
    for (const chatId of chats) {
      const gen = await scheduleFlush(adapter, chatId, taskNames.flush, 0);
      log.info('recovered_pending', { chat_id: chatId, gen });
    }

    const llmChats = await repo.getPendingLlmKeys(db);
    const retried = [];
    for (const chatId of llmChats) {
      const ctx = await repo.getState(db, 'pending_llm:' + chatId);
      if (!ctx || typeof ctx.id !== 'string') {
        await repo.deleteState(db, 'pending_llm:' + chatId);
        continue;
      }
      await enqueue(taskNames.llmRetry, { chat_id: chatId, ctx_id: ctx.id }, 0);
      retried.push(chatId);
    }
    if (retried.length > 0) {
      log.info('recovered_llm', { chats: retried.length });
    }
    return { pending: chats.length, llm: retried.length };
  }

  // ------------------------------------------------------------- S1: /bind

  async function handleBind(ev, cmd) {
    const t = now();
    const owner = await repo.getState(db, 'owner_id');
    if (owner !== null) {
      return sendNotice(ev.chatId, texts.alreadyBound);
    }

    const attemptsKey = 'bind_attempts:' + ev.userId;
    const limit = evaluateRateLimit(await kv.get(attemptsKey), t);
    if (!limit.allowed) {
      log.warn('bind_rate_limited', { user_id: ev.userId, chat_id: ev.chatId });
      return sendNotice(ev.chatId, texts.bindRateLimited);
    }

    const code = cmd.args[0];
    const stored = await repo.getState(db, 'bind_code');
    if (stored === null || code === undefined || !constantTimeEqual(code, stored)) {
      const next = registerFailure(limit.record, t);
      await kv.set(attemptsKey, next, { ttlMs: tuning.bind.windowMs });
      log.warn('bind_failed', { user_id: ev.userId, chat_id: ev.chatId, attempts: next.count });
      return sendNotice(ev.chatId, texts.bindWrong);
    }

    await repo.setState(db, 'owner_id', ev.userId);
    await repo.deleteState(db, 'bind_code');
    await kv.delete(attemptsKey);
    if (hooks.onBound) {
      await hooks.onBound();
    }
    log.info('bind_ok', { user_id: ev.userId });
    return sendNotice(ev.chatId, texts.bindOk);
  }

  // S1: не-владелец получает один вежливый отказ и больше ничего.
  async function refuse(ev) {
    const key = 'refuse:' + ev.userId;
    const last = await kv.get(key);
    const t = now();
    if (last !== null && t - Number(last) < tuning.bind.refuseCooldownMs) {
      return { refused: 'cooldown' };
    }
    await kv.set(key, t, { ttlMs: tuning.bind.refuseCooldownMs });
    log.info('refused', { user_id: ev.userId, chat_id: ev.chatId });
    await sendNotice(ev.chatId, texts.refusal);
    return { refused: 'sent' };
  }

  // ------------------------------------------------------ приём сообщения

  async function ingest(ev) {
    const chatId = ev.chatId;
    const t = now();
    const chat = await getChat(chatId);
    const profile = await resolveProfile(chat);

    let text = ev.text;
    let image = null;
    let video = null;
    let note = '';

    // B7 — вложения: голос, фото, видео, стикеры, гифки, файлы, гео, контакты.
    if (ev.kind === 'voice') {
      if (!profile.audio) {
        return sendNotice(chatId, texts.noVoice);
      }
      const file = await api.getFileContent(ev.fileId, { maxBytes: tuning.media.voiceMaxBytes });
      if (!file.ok) {
        log.error('voice_download_failed', describeApiError(file.error), { chat_id: chatId });
        return sendNotice(chatId, texts.voiceFailed);
      }
      const result = await transcribeAudio({
        fetch,
        getSecret,
        profile,
        bytes: file.bytes,
        mime: file.mime,
        boundary: tuning.media.boundaryPrefix + t,
      });
      if (!result.ok) {
        log.error('voice_failed', result.message, { chat_id: chatId, kind: result.kind });
        return sendNotice(chatId, texts.voiceFailed);
      }
      text = result.text;
    } else if (ev.kind === 'photo') {
      // Фото без vision — как и раньше: честно сказать, что не вижу.
      // У остальных вложений есть пометка, и модель ответит хотя бы по ней.
      if (!profile.vision) {
        return sendNotice(chatId, texts.noVision);
      }
      image = await loadVisionImage(ev, profile, chatId);
      note = attachmentNote(ev, texts.mediaNote, image !== null);
    } else if (ev.kind === 'video' && profile.video === true && ev.fileId !== null) {
      // Модель понимает видео целиком (video_url) — отдаём файл, а не кадр.
      const file = await api.getFileContent(ev.fileId, { maxBytes: tuning.media.videoMaxBytes });
      if (file.ok && typeof file.base64 === 'string' && file.base64.length > 0) {
        video = {
          mime: file.mime === undefined || file.mime === null ? 'video/mp4' : file.mime,
          base64: file.base64,
        };
      } else {
        log.error('video_download_failed', describeApiError(file.error), { chat_id: chatId });
      }
      note = attachmentNote(ev, texts.mediaNote, video !== null);
      if (video === null) {
        // Не скачалось целиком — хотя бы превью-кадр, если модель видит картинки.
        image = await loadVisionImage(ev, profile, chatId);
      }
    } else if (ev.kind === 'sticker' || ev.kind === 'animation'
      || ev.kind === 'video' || ev.kind === 'video_note') {
      // У фото и стикера картинка — сам файл, у видео и гифки — только превью
      // (один кадр), если модель не умеет видео целиком.
      image = await loadVisionImage(ev, profile, chatId);
      note = attachmentNote(ev, texts.mediaNote, image !== null);
    } else if (ev.kind === 'document') {
      // Мелкий текстовый файл читаем: лог, заметка, json обсудимы, а не
      // только названы. PDF и бинарь без библиотеки не разобрать.
      note = await readDocumentText(ev, chatId);
    } else if (ev.kind === 'location' || ev.kind === 'contact') {
      note = attachmentNote(ev, texts.mediaNote, false);
    }

    if (note.length > 0) {
      text = text.length > 0 ? note + '\n' + text : note;
    }

    // B6 — warmth по БД, без вызова LLM.
    const warmth = computeWarmthUpdate({
      warmth: chat.warmth,
      anchorAt: chat.warmth_anchor,
      now: t,
      replyDelayMs: chat.last_bot_message_at === null ? null : t - chat.last_bot_message_at,
      charCount: text.length,
      awaitingReply: Boolean(chat.awaiting_reply),
      shortStreak: chat.short_streak,
    });

    await updateChat(chatId, {
      warmth: warmth.warmth,
      warmth_anchor: warmth.anchorAt,
      last_warmth_deltas: JSON.stringify(warmth.deltas),
      short_streak: warmth.shortStreak,
      last_user_message_at: t,
      awaiting_reply: 0,
      pending_initiatives: 0,
    });

    await repo.addMessage(db, {
      chat_id: chatId,
      role: 'user',
      content: text,
      kind: ev.kind,
      pending: 1,
      image: image === null ? null : JSON.stringify(image),
      video: video === null ? null : JSON.stringify(video),
      message_id: ev.messageId,
      created_at: t,
    });
    await bumpUsage('message', chatId, 1);

    // B1 — поколение + отложенный flush.
    const gen = await scheduleFlush(adapter, chatId, taskNames.flush, tuning.glue.debounceMs);
    return { queued: true, gen, warmth: warmth.warmth };
  }

  async function handleUpdate(raw) {
    const ev = normalizeUpdate(raw);
    if (ev === null) {
      return { ignored: 'no_message' };
    }
    const cmd =
      ev.kind === 'text'
        ? parseCommand(ev.text, { maxArgs: tuning.tech.maxArgs })
        : { isCommand: false, name: '', args: [], raw: ev.text };

    // /bind — только пока владельца нет. Иначе чужой мог бы получить
    // второе сообщение в обход правила «один вежливый отказ и тишина».
    if (cmd.isCommand && cmd.name === 'bind') {
      const existing = await repo.getState(db, 'owner_id');
      if (existing === null || String(existing) === ev.userId) {
        return handleBind(ev, cmd);
      }
      return refuse(ev);
    }

    const owner = await repo.getState(db, 'owner_id');
    if (owner === null) {
      // Владельца ещё нет — но и /bind сюда не попал: чужие ждут /bind.
      return refuse(ev);
    }

    // Доступ: владелец или человек из списка /access. Раньше здесь был
    // только владелец, и /access со /send не имели смысла: команда
    // управления доступом сама отсекалась этим же условием.
    if (!(await hasAccess(db, ev.userId))) {
      // /whoami — единственное, что доступно постороннему: без своего id
      // владелец не сможет добавить его через /access add. Это не спам:
      // один короткий ответ на конкретную команду, а не на любое сообщение.
      if (cmd.isCommand && cmd.name === 'whoami') {
        return sendNotice(ev.chatId, texts.whoamiGuest.replace('{id}', ev.userId));
      }
      return refuse(ev);
    }

    await repo.ensureChat(db, ev.chatId, now(), {
      persona: personaConfig.default,
      model_profile: null,
      warmth: tuning.warmth.base,
    });

    // В группе не отвечаем на всё подряд: только по @упоминанию или реплаю
    // на бота. Иначе бот в общем чате забивает разговор своими репликами.
    if (ev.chatType !== 'private' && ev.addressed !== true && !cmd.isCommand) {
      return { ignored: 'not_addressed' };
    }

    // Личный чат разрешённого: запоминаем связку chat -> user, чтобы
    // canUseChat мог отличить его от группового чата и проверить доступ.
    if (ev.chatType === 'private' && (await repo.getState(db, 'chat_user:' + ev.chatId)) === null) {
      await repo.setState(db, 'chat_user:' + ev.chatId, ev.userId);
      await repo.setState(db, 'private_started:' + ev.userId, true);
    }

    // Команды управления доступом — только владелец: иначе разрешённый
    // пользователь мог бы выдать доступ кому угодно.
    // Команды управления — только владелец. Иначе гость мог бы через
    // /persona set поменять персону во всех чатах сразу (она глобальная),
    // а /access и /send вообще выдать себе или другим лишние права.
    if (cmd.isCommand && OWNER_ONLY_COMMANDS.includes(cmd.name)) {
      if (String(owner) !== ev.userId) {
        return sendNotice(ev.chatId, texts.onlyOwner);
      }
      if (cmd.name === 'access') {
        return manageAccess(ev, cmd);
      }
      if (cmd.name === 'send') {
        return sendAsBot(ev);
      }
    }

    if (cmd.isCommand) {
      return handleCommand(bot, ev.chatId, ev, cmd);
    }
    return ingest(ev);
  }

  // ------------------------------------------------------------- память чата

  function joinPending(rows) {
    let text = '';
    for (const row of rows) {
      if (text.length > 0) {
        text += '\n';
      }
      text += row.content;
      if (text.length >= tuning.glue.maxChars) {
        break;
      }
    }
    return text.slice(0, tuning.glue.maxChars);
  }

  // Первое вложение нужного вида из пачки: image или video (JSON в колонке).
  function firstMedia(rows, column) {
    for (const row of rows) {
      if (row[column]) {
        try {
          return JSON.parse(row[column]);
        } catch (err) {
          return null;
        }
      }
    }
    return null;
  }

  // Суммаризация при переполнении окна — тем же провайдером.
  async function maybeSummarize(chat) {
    const chatId = chat.chat_id;
    const total = await repo.countMessages(db, chatId);
    if (total <= tuning.memory.maxMessages) {
      return false;
    }
    const old = await repo.getOldestMessages(db, chatId, total - tuning.memory.keepRecent);
    if (old.length === 0) {
      return false;
    }
    const day = dayKey();
    if ((await repo.getUsage(db, day, 'llm')) >= tuning.budget.llmCallsPerDay) {
      return false;
    }
    const profile = await resolveProfile(chat);
    const result = await callLlm({
      fetch,
      kv,
      now,
      getSecret,
      profile,
      messages: buildSummaryMessages({ system: texts.summarizeSystem, oldMessages: old }),
      limiter,
    });
    if (result.ok || result.kind === 'network' || result.kind === 'http' || result.kind === 'parse' || result.kind === 'empty') {
      await repo.bumpUsage(db, day, chatId, 'llm', 1);
    }
    if (!result.ok) {
      log.warn('summarize_failed', { chat_id: chatId, kind: result.kind });
      return false;
    }
    // Пересуммируем ВМЕСТЕ со старой сводкой и сжимаем результат под лимит,
    // иначе при заполненной сводке новые факты обрезаются насовсем.
    const merged = (chat.summary ? chat.summary + '\n' : '') + result.content.trim();
    const summary = merged.slice(0, tuning.memory.summaryMaxChars);
    await updateChat(chatId, { summary });
    const ids = [];
    for (const row of old) {
      ids.push(row.id);
    }
    await repo.deleteMessagesByIds(db, ids);
    return summary;
  }

  // ------------------------------------------------------------- контекст LLM

  async function savePendingLlm(ctx, patch) {
    await repo.setState(db, 'pending_llm:' + ctx.chatId, Object.assign({}, ctx, patch));
  }

  async function clearPendingLlm(chatId, ctxId) {
    const current = await repo.getState(db, 'pending_llm:' + chatId);
    if (current && current.id === ctxId) {
      await repo.deleteState(db, 'pending_llm:' + chatId);
    }
  }

  async function scheduleLlmRetry(ctx, delayMs) {
    await enqueue(taskNames.llmRetry, { chat_id: ctx.chatId, ctx_id: ctx.id }, delayMs);
  }

  // Один шаг работы с моделью: попытка -> повтор / поиск / финальный ответ.
  async function runLlmStep(ctx) {
    const chatId = ctx.chatId;

    if (
      (ctx.source === 'flush' || ctx.source === 'warmup') &&
      (await isStaleGeneration(kv, chatId, ctx.gen))
    ) {
      await clearPendingLlm(chatId, ctx.id);
      return { skipped: 'stale' };
    }

    const day = dayKey();
    // S5 — дневной бюджет: вежливое «занят» без вызова LLM.
    if ((await repo.getUsage(db, day, 'llm')) >= tuning.budget.llmCallsPerDay) {
      await clearPendingLlm(chatId, ctx.id);
      await sendNotice(chatId, texts.busy);
      return { skipped: 'budget' };
    }

    const chat = await getChat(chatId);
    const profile = await resolveProfile(chat);
    const result = await callLlm({ fetch, kv, now, getSecret, profile, messages: ctx.messages, limiter });
    // Бюджет списываем только за РЕАЛЬНЫЙ вызов: «нет ключа» и разомкнутый
    // breaker запроса не делают, тратить лимит на них нельзя.
    const spentCall = result.ok || result.kind === 'network' || result.kind === 'http' || result.kind === 'parse' || result.kind === 'empty' || result.kind === 'too_big';
    if (spentCall) {
      await repo.bumpUsage(db, day, chatId, 'llm', 1);
    }

    if (!result.ok) {
      // Число повторов — из профиля, но не больше общего потолка.
      const maxAttempts = Math.min(profile.retries + 1, tuning.llm.maxAttempts);
      if (result.retryable && ctx.attempt < maxAttempts) {
        const delayMs = backoffDelayMs(ctx.attempt, random());
        await savePendingLlm(ctx, { attempt: ctx.attempt + 1 });
        await scheduleLlmRetry(ctx, delayMs);
        return { retry: true, delayMs };
      }
      await repo.bumpUsage(db, day, chatId, 'error', 1);
      await clearPendingLlm(chatId, ctx.id);
      log.error('llm_failed', result.message, { chat_id: chatId, kind: result.kind });
      // «Нет ключа» — это не поломка, а ненастроенность. Сказать прямо.
      let notice = texts.llmError;
      if (result.kind === 'no_key') {
        notice = texts.noLlmKey;
      } else if (result.kind === 'breaker') {
        notice = texts.llmOverloaded;
      }
      await sendNotice(chatId, notice);
      return { failed: result.kind };
    }

    // B3 — перехват тега <search>: юзеру он не уходит никогда.
    const tag = extractSearchTag(result.content, { maxQueryChars: tuning.search.queryMaxChars });
    if (tag.query !== null && !ctx.searched) {
      if ((await repo.getUsage(db, day, 'search')) >= tuning.search.dailyLimit) {
        await clearPendingLlm(chatId, ctx.id);
        await sendNotice(chatId, texts.noSearchCredits);
        return { skipped: 'no_search_credits' };
      }
      const found = await serperSearch({ fetch, kv, getSecret, query: tag.query });
      if (!found.cached) {
        await repo.bumpUsage(db, day, chatId, 'search', 1);
      }
      if (!found.ok) {
        if (found.retryable && ctx.searchAttempts < tuning.search.networkRetries) {
          const delayMs = backoffDelayMs(ctx.searchAttempts + 1, random());
          await savePendingLlm(ctx, { searchAttempts: ctx.searchAttempts + 1, attempt: 1 });
          await scheduleLlmRetry(ctx, delayMs);
          return { retry: 'search', delayMs };
        }
        await clearPendingLlm(chatId, ctx.id);
        log.error('search_failed', found.message, { chat_id: chatId, kind: found.kind });
        await sendNotice(chatId, texts.noSearchCredits);
        return { failed: 'search' };
      }
      const next = Object.assign({}, ctx, {
        searched: true,
        attempt: 1,
        messages: ctx.messages.concat([
          { role: 'assistant', content: '<search>' + tag.query + '</search>' },
          {
            role: 'user',
            content: 'результаты поиска:\n' + found.text + '\n' + texts.searchResultsHint,
          },
        ]),
      });
      await savePendingLlm(next, {});
      await scheduleLlmRetry(next, 0);
      return { search: true, cached: found.cached };
    }

    // Пока ждали сеть, поколение могло смениться (/reset или новое сообщение).
    // Тогда старый ответ не отправляем и в память не пишем.
    if (ctx.source === 'flush' && (await isStaleGeneration(kv, chatId, ctx.gen))) {
      await clearPendingLlm(chatId, ctx.id);
      return { skipped: 'stale_after_llm' };
    }
    return finalizeReply(ctx, result.content);
  }

  // Ответ -> куски -> outbox -> цепочка задач send-chunk.
  async function finalizeReply(ctx, content) {
    const chatId = ctx.chatId;
    const R = tuning.reply;

    // Реакция вместо ответа: <react>🔥</react>. Тег вырезаем всегда, чтобы он
    // не дошёл до юзера; ставим реакцию только на сообщение юзера, если
    // модель не написала ничего кроме неё.
    const reacted = extractReactTag(content, tuning.react.maxLength);
    if (reacted.emoji !== null && reacted.only && ctx.messageId !== undefined && ctx.messageId !== null) {
      const res = await api.setMessageReaction(chatId, ctx.messageId, reacted.emoji);
      if (!res.ok) {
        log.warn('reaction_failed', { chat_id: chatId, error: res.error });
      }
    }

    // Факты о человеке: модель дописывает их тегом <fact>. Юзеру они не идут,
    // зато переживают суммаризацию истории.
    const withFacts = extractFactTags(reacted.rest);
    for (const fact of withFacts.facts) {
      await addFact(db, chatId, fact, tuning.memory.facts);
    }

    const clean = stripSearchTags(withFacts.rest).trim().slice(0, tuning.llm.maxContentChars);

    const pieces = [];
    for (const part of splitReplies(clean, '|||')) {
      for (const chunk of chunkText(part, R.maxChunkChars)) {
        pieces.push(chunk);
      }
    }
    if (pieces.length === 0) {
      await clearPendingLlm(chatId, ctx.id);
      if (reacted.emoji !== null && reacted.only) {
        // Юзер и так получил реакцию — молчим, это и задумано.
        return { reacted: reacted.emoji };
      }
      await sendNotice(chatId, texts.llmError);
      return { failed: 'empty_reply' };
    }

    const chunks = [];
    for (const text of pieces) {
      chunks.push({
        text,
        delayMs: typingDelayMs(text.length, random(), {
          baseMs: R.typingBaseMs,
          msPerChar: R.typingMsPerChar,
          maxMs: R.typingMaxMs,
          jitterMs: R.typingJitterMs,
        }),
      });
    }

    const outbox = {
      // Идентификатор обязан быть уникальным: при двух ответах в одну
      // миллисекунду одинаковый id ломал защиту «свой/чужой outbox».
      id: chatId + ':' + now() + ':' + (outboxCounter += 1),
      gen: ctx.gen,
      source: ctx.source,
      type: ctx.type === undefined ? null : ctx.type,
      chunks,
      full: clean,
    };
    await repo.setState(db, 'outbox:' + chatId, outbox);
    await clearPendingLlm(chatId, ctx.id);
    await enqueue(taskNames.sendChunk, { chat_id: chatId, outbox_id: outbox.id, idx: 0, phase: 'typing' }, 0);
    return { outbox: outbox.id, chunks: chunks.length };
  }

  // ------------------------------------------------------------------ задачи

  async function flush(payload) {
    const chatId = payload.chat_id;
    const gen = payload.gen;
    if (await isStaleGeneration(kv, chatId, gen)) {
      return { skipped: 'stale' };
    }
    const pending = await repo.getPendingMessages(db, chatId, tuning.glue.maxMessages);
    if (pending.length === 0) {
      return { skipped: 'empty' };
    }
    // Пачка могла быть больше лимита: остаток обработаем следующей задачей,
    // иначе «хвост» висит вечно, потому что все прошлые flush устарели.
    const remaining = await repo.countPendingMessages(db, chatId);
    const hasTail = remaining > pending.length;
    if (hasTail) {
      await enqueue(taskNames.flush, { chat_id: chatId, gen }, 0);
    }

    const ids = [];
    for (const row of pending) {
      ids.push(row.id);
    }
    await repo.markMessagesDone(db, ids);

    const chat = await getChat(chatId);
    const summaryAfter = await maybeSummarize(chat);

    const history = await repo.getRecentMessages(db, chatId, tuning.memory.contextMessages, ids);
    const system = await buildSystem(chat, searchAvailable());

    // Если кинули ссылку, подтягиваем заголовок страницы: модель обсудит её,
    // а не будет гадать по URL. Ошибка сети не мешает ответу.
    const userText = joinPending(pending);
    const linkLines = await describeLinks(fetch, userText);

    const facts = await listFacts(db, chatId, tuning.memory.facts.inPrompt);
    const factsText = facts.length === 0 ? '' : texts.factsHeader + '\n' + facts.join('\n');

    const messages = buildMessages({
      system,
      // P0 №5: иначе старые строки уже удалены, а ответ строится по старой сводке.
      summary: [summaryAfter === undefined ? chat.summary : summaryAfter, factsText]
        .filter((part) => typeof part === 'string' && part.length > 0)
        .join('\n'),
      history,
      userText: linkLines.length === 0 ? userText : userText + '\n' + linkLines.join('\n'),
      image: firstMedia(pending, 'image'),
      video: firstMedia(pending, 'video'),
    });

    // Реакцию ставим на последнее сообщение юзера из пачки.
    let messageId = null;
    for (const row of pending) {
      if (row.message_id !== null && row.message_id !== undefined) {
        messageId = row.message_id;
      }
    }

    const ctx = {
      id: chatId + ':' + now(),
      source: 'flush',
      chatId,
      gen,
      messageId,
      attempt: 1,
      searched: false,
      searchAttempts: 0,
      messages,
    };
    return runLlmStep(ctx);
  }

  async function llmRetry(payload) {
    const ctx = await repo.getState(db, 'pending_llm:' + payload.chat_id);
    if (!ctx || ctx.id !== payload.ctx_id) {
      return { skipped: 'ctx_gone' };
    }
    return runLlmStep(ctx);
  }

  // Удаляет состояние outbox, только если оно всё ещё принадлежит нам.
  async function deleteOwnOutbox(chatId, outboxId) {
    const current = await repo.getState(db, 'outbox:' + chatId);
    if (current === null || current.id === outboxId) {
      await repo.deleteState(db, 'outbox:' + chatId);
    }
  }

  async function finishOutbox(chatId, outbox) {
    const t = now();
    await repo.addMessage(db, {
      chat_id: chatId,
      role: 'assistant',
      content: outbox.full,
      kind: 'text',
      pending: 0,
      image: null,
      video: null,
      created_at: t,
    });

    const lastChunk = outbox.chunks[outbox.chunks.length - 1].text;
    const patch = {
      last_bot_message_at: t,
      awaiting_reply: lastChunk.trim().endsWith('?') ? 1 : 0,
    };

    if (outbox.source === 'initiative') {
      const chat = await getChat(chatId);
      patch.pending_initiatives = (chat.pending_initiatives === null ? 0 : chat.pending_initiatives) + 1;
      patch.last_initiative_type = outbox.type;
      patch.last_initiative_at = t;
      await updateChat(chatId, patch);
      const span = tuning.initiative.warmupMaxMs - tuning.initiative.warmupMinMs;
      await enqueue(
        taskNames.warmup,
        { chat_id: chatId, initiative_at: t },
        tuning.initiative.warmupMinMs + Math.floor(random() * span),
      );
    } else {
      await updateChat(chatId, patch);
    }
    // Удаляем только свой outbox: пока шла отправка, юзер мог получить
    // новый ответ, и его состояние удалять нельзя.
    await deleteOwnOutbox(chatId, outbox.id);
  }

  async function sendChunk(payload) {
    const chatId = payload.chat_id;
    const outbox = await repo.getState(db, 'outbox:' + chatId);
    if (!outbox || outbox.id !== payload.outbox_id) {
      return { skipped: 'outbox_gone' };
    }
    if (outbox.source === 'flush' && (await isStaleGeneration(kv, chatId, outbox.gen))) {
      // Юзер написал новое — старый ответ не досылаем, его перекроет новый flush.
      // Чужой (более новый) outbox при этом не трогаем.
      await deleteOwnOutbox(chatId, outbox.id);
      return { skipped: 'stale' };
    }

    const chunk = outbox.chunks[payload.idx];
    if (!chunk) {
      await finishOutbox(chatId, outbox);
      return { skipped: 'no_chunk' };
    }

    if (payload.phase === 'typing') {
      // Telegram гасит индикатор «печатает…» примерно за 5 секунд, поэтому
      // долгую паузу режем на шаги и продлеваем индикатор перед каждым.
      // Каждый шаг заодно перепроверяет поколение: новый вопрос юзера
      // обрывает паузу, а не ждёт её конца.
      await api.sendChatAction(chatId, 'typing');
      const left = typeof payload.left === 'number' ? payload.left : chunk.delayMs;
      const step = Math.min(Math.max(tuning.reply.typingRefreshMs, 1), left);
      const done = step >= left;
      await enqueue(
        taskNames.sendChunk,
        {
          chat_id: chatId,
          outbox_id: outbox.id,
          idx: payload.idx,
          phase: done ? 'text' : 'typing',
          left: left - step,
        },
        step,
      );
      return { typing: payload.idx, left: left - step };
    }

    const sent = await sendChunkWithFallback(api, chatId, chunk.text, PARSE_MODE);
    if (!sent.ok) {
      await bumpUsage('error', chatId, 1);
      log.error('send_failed', sent.error, { chat_id: chatId });
      await deleteOwnOutbox(chatId, outbox.id);
      return { failed: sent.error };
    }

    // «Живая» опечатка: редко, только на длинном куске и только у настоящего
    // ответа (не у служебных сообщений). Отправили с ошибкой, потом правим.
    await maybeScheduleTypo(chatId, chunk.text);

    const nextIdx = payload.idx + 1;
    if (nextIdx >= outbox.chunks.length) {
      await finishOutbox(chatId, outbox);
      return { done: true, chunks: outbox.chunks.length };
    }
    await enqueue(
      taskNames.sendChunk,
      { chat_id: chatId, outbox_id: outbox.id, idx: nextIdx, phase: 'typing' },
      0,
    );
    return { sent: payload.idx };
  }

  // Опечатка: шлём сразу с перестановкой, а через editDelayMs «замечаем»
  // и правим. Это косметика живости: любая ошибка правки не должна ломать
  // доставку, поэтому только лог.
  async function maybeScheduleTypo(chatId, text) {
    const TY = tuning.typo;
    if (TY.chance <= 0 || text.length < TY.minChars) {
      return false;
    }
    const roll = random();
    if (roll >= TY.chance) {
      return false;
    }
    let fixed = text;
    if (random() < TY.extraWordChance) {
      const index = Math.floor(random() * TY.extraWords.length);
      fixed = text + ' ' + TY.extraWords[index];
    } else {
      const typo = makeTypo(text, random(), { swapWindow: TY.swapWindow });
      if (typo === null) {
        return false;
      }
      fixed = typo;
    }
    const shown = await sendChunkForId(api, chatId, fixed, PARSE_MODE);
    if (shown.messageId === null) {
      return false;
    }
    await enqueue(taskNames.fixTypo, { chat_id: chatId, message_id: shown.messageId, text }, TY.editDelayMs);
    return true;
  }

  async function fixTypo(payload) {
    const res = await api.editMessageText(payload.chat_id, payload.message_id, payload.text, {
      parseMode: PARSE_MODE,
    });
    if (!res.ok) {
      log.warn('typo_edit_failed', { chat_id: payload.chat_id, error: res.error });
      return { failed: 'edit' };
    }
    return { edited: payload.message_id };
  }

  // B4 — разогрев: второе сообщение. Задача обязана выйти, если юзер уже ответил.
  async function warmup(payload) {
    const chatId = payload.chat_id;
    const chat = await getChat(chatId);
    if (!chat) {
      return { skipped: 'no_chat' };
    }
    if (chat.last_user_message_at !== null && chat.last_user_message_at > payload.initiative_at) {
      return { skipped: 'user_replied' };
    }
    if (!chat.awaiting_reply) {
      return { skipped: 'not_awaiting' };
    }

    const day = dayKey();
    if (tuning.initiative.warmupCountsTowardLimit) {
      if ((await repo.getUsage(db, day, 'initiative')) >= tuning.initiative.dailyLimit) {
        return { skipped: 'daily_limit' };
      }
      await repo.bumpUsage(db, day, chatId, 'initiative', 1);
    }

    const history = await repo.getRecentMessages(db, chatId, tuning.memory.contextMessages, []);
    const system = await buildSystem(chat, false);
    const messages = buildInitiativeMessages({
      system,
      summary: chat.summary,
      history,
      heartbeat: await heartbeatPrompt(chat),
      type: 'warmup',
      elapsedMs: silenceMs(chat, now()),
    });
    const ctx = {
      id: chatId + ':' + now(),
      source: 'warmup',
      chatId,
      gen: await currentGeneration(kv, chatId),
      attempt: 1,
      searched: false,
      searchAttempts: 0,
      type: 'warmup',
      messages,
    };
    return runLlmStep(ctx);
  }

  // Настроение дня: один раз в сутки на чат. Без вызова LLM: короткая
  // строка из готовых типов. Задача — разнообразить инициативы, а не
  // тратить на это дневной бюджет (его и так ест сама инициатива).
  async function ensureMood(chatId, day) {
    const key = 'mood:' + chatId;
    const saved = await kv.get(key);
    if (saved && saved.day === day) {
      return saved.text;
    }
    if (random() >= tuning.mood.chance) {
      return null;
    }
    const types = texts.moodTypes;
    const text = types[Math.floor(random() * types.length)].slice(0, tuning.mood.maxChars);
    await kv.set(key, { day, text }, { ttlMs: tuning.mood.moodTtlMs });
    return text;
  }

  // B4/B5 — тик cron: пересчёт шанса и строка в initiative_log для каждого чата.
  async function tick() {
    const t = now();
    const local = toLocalParts(t, timeZone);
    const day = local.dateKey;
    const chats = await repo.listChats(db);
    const results = [];

    for (const chat of chats) {
      const chatId = String(chat.chat_id);
      try {

      const decayed = applyDecay({ warmth: chat.warmth, anchorAt: chat.warmth_anchor, now: t });
      if (decayed.periods > 0) {
        await updateChat(chatId, { warmth: decayed.warmth, warmth_anchor: decayed.anchorAt });
      }
      const warmth = decayed.warmth;

      const initiativesToday = await repo.getUsage(db, day, 'initiative');
      const candidateType = pickInitiativeType(random, initiativeTypes);
      const computed = computeInitiative({
        now: t,
        lastUserMessageAt: chat.last_user_message_at,
        local,
        pendingIgnores: chat.pending_initiatives,
        lastType: chat.last_initiative_type,
        candidateType,
        awaitingReply: Boolean(chat.awaiting_reply),
        muted: chat.muted_until !== null && chat.muted_until > t,
        warmth,
        initiativesToday,
        lastInitiativeAt: chat.last_initiative_at,
      });
      const roll = rollInitiative(computed, random);
      await repo.insertInitiativeLog(
        db,
        toLogRow(t, chatId, computed, roll, local, warmth, chat.last_initiative_at),
      );
      await repo.pruneInitiativeLog(db, chatId, tuning.initiative.maxHistory);

      if (roll.decision !== 'fire') {
        results.push({ chat_id: chatId, skipped: roll.reason });
        continue;
      }

      await repo.bumpUsage(db, day, chatId, 'initiative', 1);
      const history = await repo.getRecentMessages(db, chatId, tuning.memory.contextMessages, []);
      const mood = await ensureMood(chatId, day);
      const system = await buildSystem(chat, false, local);
      const systemWithMood = mood === null ? system : system + '\n' + texts.moodHeader + mood;
      const messages = buildInitiativeMessages({
        system: systemWithMood,
        summary: chat.summary,
        history,
        heartbeat: await heartbeatPrompt(chat),
        type: computed.type,
        elapsedMs: silenceMs(chat, t),
      });
      const ctx = {
        id: chatId + ':' + t,
        source: 'initiative',
        chatId,
        gen: await currentGeneration(kv, chatId),
        attempt: 1,
        searched: false,
        searchAttempts: 0,
        type: computed.type,
        messages,
      };
        results.push(await runLlmStep(ctx));
      } catch (err) {
        // Ошибка одного чата не должна лишать остальных пересчёта.
        log.error('tick_chat_failed', err, { chat_id: chatId });
        results.push({ chat_id: chatId, failed: 'tick_chat' });
      }
    }
    return results;
  }

  // /heartbeat now — принудительная инициатива (для ручной проверки).
  async function forceInitiative(chatId) {
    const chat = await getChat(chatId);
    if (!chat) {
      return { skipped: 'no_chat' };
    }
    const t = now();
    const local = toLocalParts(t, timeZone);
    const type = pickInitiativeType(random, initiativeTypes);
    await repo.bumpUsage(db, local.dateKey, chatId, 'initiative', 1);
    await repo.insertInitiativeLog(
      db,
      toLogRow(
        t,
        chatId,
        {
          hours: chat.last_user_message_at === null ? 0 : (t - chat.last_user_message_at) / tuning.time.hour,
          base: tuning.initiative.base,
          weekdayCoef: tuning.initiative.weekdayCoef[local.weekday],
          penIgnore: 0,
          penRepeat: 0,
          chance: 1,
          mode: 'forced',
          reason: null,
          type,
        },
        { decision: 'fire', reason: 'forced', roll: 0 },
        local,
        chat.warmth,
      ),
    );
    const history = await repo.getRecentMessages(db, chatId, tuning.memory.contextMessages, []);
    const system = await buildSystem(chat, false);
    const messages = buildInitiativeMessages({
      system,
      summary: chat.summary,
      history,
      heartbeat: await heartbeatPrompt(chat),
      type,
      elapsedMs: silenceMs(chat, t),
    });
    const ctx = {
      id: chatId + ':' + t,
      source: 'initiative',
      chatId,
      gen: await currentGeneration(kv, chatId),
      attempt: 1,
      searched: false,
      searchAttempts: 0,
      type,
      messages,
    };
    return runLlmStep(ctx);
  }

  async function runTask(name, payload) {
    if (name === taskNames.flush) {
      return flush(payload);
    }
    if (name === taskNames.llmRetry) {
      return llmRetry(payload);
    }
    if (name === taskNames.sendChunk) {
      return sendChunk(payload);
    }
    if (name === taskNames.fixTypo) {
      return fixTypo(payload);
    }
    if (name === taskNames.warmup) {
      return warmup(payload);
    }
    if (name === taskNames.tick) {
      return tick();
    }
    log.warn('unknown_task', { task: name });
    return { skipped: 'unknown_task' };
  }

  const bot = {
    adapter,
    timeZone,
    db,
    api,
    kv,
    now,
    localNow,
    dayKey,
    boot,
    recover,
    handleUpdate,
    runTask,
    tick,
    forceInitiative,
    sendNotice,
    resetChat,
    getChat,
    updateChat,
    getState,
    setState,
    bumpUsage,
    loadPersona,
    savePersona,
    listPersonas,
    resolvePersona,
    resolveProfile,
  };

  return bot;
}
