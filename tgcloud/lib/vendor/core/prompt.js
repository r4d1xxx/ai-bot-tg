// Сборка системного промпта и сообщений для LLM. Чистый модуль.
import { texts, tuning } from '../config/config.js';
import { warmthHint } from './warmth.js';
import { formatDate, formatSpan } from './localtime.js';

const WEEKDAY_NAMES = {
  mon: 'понедельник',
  tue: 'вторник',
  wed: 'среда',
  thu: 'четверг',
  fri: 'пятница',
  sat: 'суббота',
  sun: 'воскресенье',
};

// Системный промпт: персона + правила стиля + подсказка warmth + локальное время.
export function buildSystemPrompt(input) {
  const { persona, warmth, local, searchEnabled } = input;
  const parts = [persona.system, texts.styleRules];
  if (searchEnabled) {
    parts.push(texts.searchHint);
  }
  if (tuning.react.chanceHint) {
    parts.push(texts.reactHint);
  }
  parts.push(texts.factsHint);
  const hint = warmthHint(warmth);
  if (hint === 'warm') {
    parts.push(texts.warmHint);
  } else if (hint === 'cold') {
    parts.push(texts.coldHint);
  }
  const dayName = WEEKDAY_NAMES[local.weekday] === undefined ? local.weekday : WEEKDAY_NAMES[local.weekday];
  const date = formatDate(local);
  parts.push('сейчас ' + local.hm + ', ' + dayName + (date.length > 0 ? ', ' + date : '') + '.');
  return parts.filter((part) => typeof part === 'string' && part.length > 0).join('\n');
}

// История + текущая реплика пользователя (и картинка/видео, если есть).
// video приходит только от моделей, которые понимают видео целиком; иначе
// pipeline кладёт превью-кадр в image.
export function buildMessages(input) {
  const { system, summary, history, userText, image, video } = input;
  const messages = [{ role: 'system', content: system }];
  if (summary) {
    messages.push({ role: 'system', content: 'память о прошлых сообщениях: ' + summary });
  }
  for (const item of history) {
    messages.push({ role: item.role, content: item.content });
  }
  if (video) {
    // video_url: так видео принимают OpenAI-совместимые сервера (vLLM, OpenRouter).
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: userText.length > 0 ? userText : texts.videoPrompt },
        { type: 'video_url', video_url: { url: 'data:' + video.mime + ';base64,' + video.base64 } },
      ],
    });
  } else if (image) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: userText.length > 0 ? userText : texts.photoPrompt },
        { type: 'image_url', image_url: { url: 'data:' + image.mime + ';base64,' + image.base64 } },
      ],
    });
  } else {
    messages.push({ role: 'user', content: userText });
  }
  return messages;
}

// Сообщения для инициативы и разогрева: heartbeat-промпт + тип инициативы.
// elapsedMs — сколько прошло с последнего сообщения юзера. Без него модель
// не отличает «болтали пять минут назад» от «молчим третий день» и в обоих
// случаях тянет тему из истории — отсюда неуместные «продолжения» в ночи.
export function buildInitiativeMessages(input) {
  const { system, summary, history, heartbeat, type, elapsedMs } = input;
  const messages = [{ role: 'system', content: system }];
  if (summary) {
    messages.push({ role: 'system', content: 'память о прошлых сообщениях: ' + summary });
  }
  for (const item of history) {
    messages.push({ role: item.role, content: item.content });
  }

  const known = typeof elapsedMs === 'number' && elapsedMs >= 0;
  const stale = known && elapsedMs >= tuning.initiative.staleTopicMs;
  let instruction = texts.initiative[type] === undefined ? texts.initiative.thought : texts.initiative[type];
  // Тема, которая остыла, — уже не «прошлая тема»: «продолжи» здесь звучит
  // как разговор сам с собой. Подставляем свежую реплику вместо продолжения.
  if (stale && type === 'continuation') {
    instruction = texts.initiative.fresh;
  }

  const lines = [heartbeat];
  if (known) {
    lines.push(texts.initiativeSilence.replace('{span}', formatSpan(elapsedMs)));
  }
  if (stale) {
    lines.push(texts.initiativeStale);
  }
  lines.push(instruction);
  lines.push(texts.initiativeTail);

  messages.push({
    role: 'user',
    content: lines.join('\n'),
  });
  return messages;
}

// Сообщения для суммаризации старой части переписки.
export function buildSummaryMessages(input) {
  const { system, oldMessages } = input;
  const lines = oldMessages.map((item) => item.role + ': ' + item.content);
  return [
    { role: 'system', content: system },
    { role: 'user', content: texts.summarizePrompt + '\n\n' + lines.join('\n') },
  ];
}
