// Команды владельца. Разбор — в core/parse.js, тексты — в config.texts.
import { tuning, texts, providers } from '../config/config.js';
import * as repo from './db.js';
import { buildStatusText, buildInitiativeText } from './status.js';

const PERSONA_FIELDS = ['system', 'heartbeat', 'model_profile'];

async function handleMute(bot, chatId, args) {
  const minutes = Number(args[0]);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return bot.sendNotice(chatId, texts.muteHelp);
  }
  await bot.updateChat(chatId, { muted_until: bot.now() + Math.round(minutes * tuning.time.minute) });
  return bot.sendNotice(chatId, texts.muted.replace('{minutes}', String(minutes)));
}

async function handleModel(bot, chatId, args) {
  const chat = await bot.getChat(chatId);
  if (args.length === 0) {
    const current =
      chat.model_profile === null || chat.model_profile === undefined
        ? texts.modelDefault
        : chat.model_profile;
    return bot.sendNotice(
      chatId,
      texts.modelList
        .replace('{current}', current)
        .replace('{names}', Object.keys(providers.profiles).join(', ')),
    );
  }
  const name = args[0];
  if (!providers.profiles[name]) {
    return bot.sendNotice(chatId, texts.modelUnknown.replace('{name}', name));
  }
  await bot.updateChat(chatId, { model_profile: name });
  return bot.sendNotice(chatId, texts.modelSet.replace('{name}', name));
}

async function handlePersona(bot, chatId, args) {
  const chat = await bot.getChat(chatId);
  const sub = args[0];

  if (sub === undefined) {
    const persona = await bot.resolvePersona(chat);
    const names = await bot.listPersonas();
    return bot.sendNotice(
      chatId,
      texts.personaList.replace('{current}', persona.name).replace('{names}', names.join(', ')),
    );
  }

  if (sub === 'use') {
    const name = args[1];
    const persona = name === undefined ? null : await bot.loadPersona(name);
    if (!persona) {
      return bot.sendNotice(chatId, texts.personaUnknown.replace('{name}', name === undefined ? '' : name));
    }
    await bot.updateChat(chatId, { persona: name });
    return bot.sendNotice(chatId, texts.personaSet.replace('{name}', name));
  }

  if (sub === 'set') {
    const name = args[1];
    const field = args[tuning.tech.personaFieldIndex];
    if (name === undefined || field === undefined || PERSONA_FIELDS.indexOf(field) < 0) {
      return bot.sendNotice(chatId, texts.personaSetHelp);
    }
    const value = args.slice(tuning.tech.personaPrefixWords).join(' ');
    const existing = await bot.loadPersona(name);
    const persona =
      existing === null
        ? { name, system: '', heartbeat: '', model_profile: providers.default }
        : Object.assign({}, existing);
    persona[field] = value;
    await bot.savePersona(persona);
    return bot.sendNotice(chatId, texts.personaUpdated.replace('{name}', name).replace('{field}', field));
  }

  return bot.sendNotice(chatId, texts.personaHelp);
}

async function handleHeartbeat(bot, chatId, args) {
  const chat = await bot.getChat(chatId);
  const persona = await bot.resolvePersona(chat);

  if (args[0] === 'set') {
    const value = args.slice(1).join(' ');
    const next = Object.assign({}, persona, { heartbeat: value });
    await bot.savePersona(next);
    return bot.sendNotice(chatId, texts.heartbeatSet);
  }

  if (args[0] === 'now') {
    const result = await bot.forceInitiative(chatId);
    const tail =
      result.skipped === undefined
        ? texts.heartbeatSent
        : texts.heartbeatSkipped.replace('{reason}', String(result.skipped));
    return bot.sendNotice(chatId, texts.heartbeatNow.replace('{result}', tail));
  }

  return bot.sendNotice(chatId, texts.heartbeatInfo.replace('{text}', persona.heartbeat));
}

async function handleInitiative(bot, chatId, args) {
  const asked = Number(args[0]);
  let limit = tuning.initiative.historyLimit;
  if (Number.isFinite(asked) && asked > 0) {
    limit = Math.min(Math.floor(asked), tuning.initiative.maxHistory);
  }
  return bot.sendNotice(chatId, await buildInitiativeText(bot, chatId, limit));
}

export async function handleCommand(bot, chatId, ev, cmd) {
  const name = cmd.name;
  const args = cmd.args;

  if (name === 'start') {
    return bot.sendNotice(chatId, texts.start);
  }
  if (name === 'help') {
    return bot.sendNotice(chatId, texts.help);
  }
  if (name === 'whoami') {
    const owner = await repo.getState(bot.db, 'owner_id');
    const template = String(owner) === ev.userId ? texts.whoamiOwner : texts.whoamiGuest;
    return bot.sendNotice(chatId, template.replace('{id}', ev.userId));
  }
  if (name === 'status') {
    return bot.sendNotice(chatId, await buildStatusText(bot, chatId));
  }
  if (name === 'initiative') {
    return handleInitiative(bot, chatId, args);
  }
  if (name === 'reset') {
    // Сбрасываем поколение ДО очистки: ответ, который уже летит от LLM,
    // должен быть признан устаревшим, иначе старая беседа вернётся в чат.
    await bot.resetChat(chatId);
    return bot.sendNotice(chatId, texts.resetDone);
  }
  if (name === 'mute') {
    return handleMute(bot, chatId, args);
  }
  if (name === 'model') {
    return handleModel(bot, chatId, args);
  }
  if (name === 'persona') {
    return handlePersona(bot, chatId, args);
  }
  if (name === 'heartbeat') {
    return handleHeartbeat(bot, chatId, args);
  }
  return bot.sendNotice(chatId, texts.unknownCommand);
}
