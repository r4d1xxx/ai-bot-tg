// /status и /initiative — тексты для владельца. Числа берутся из БД и конфига.
import { tuning } from '../config/config.js';
import * as repo from './db.js';
import { applyDecay, formatWarmth } from './warmth.js';

function num(value) {
  return Number(value === undefined || value === null ? 0 : value);
}

// «2 д 3 ч 15 мин» — без магических чисел: единицы из tuning.time.
export function formatDuration(ms) {
  const T = tuning.time;
  const minutesPerHour = T.hour / T.minute;
  const hoursPerDay = T.day / T.hour;
  const totalMinutes = Math.floor(ms / T.minute);
  const days = Math.floor(totalMinutes / (minutesPerHour * hoursPerDay));
  const hours = Math.floor(totalMinutes / minutesPerHour) - days * hoursPerDay;
  const minutes = totalMinutes - days * minutesPerHour * hoursPerDay - hours * minutesPerHour;
  const parts = [];
  if (days > 0) {
    parts.push(days + ' д');
  }
  if (hours > 0) {
    parts.push(hours + ' ч');
  }
  parts.push(minutes + ' мин');
  return parts.join(' ');
}

function left(used, limit) {
  return Math.max(0, limit - used) + ' из ' + limit;
}

function deltasText(raw) {
  if (!raw) {
    return 'нет';
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return 'нет';
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return 'нет';
  }
  const parts = [];
  for (const item of parsed) {
    const sign = item.value > 0 ? '+' : '';
    parts.push(item.label + ' ' + sign + item.value);
  }
  return parts.join(', ');
}

export async function buildStatusText(bot, chatId) {
  const t = bot.now();
  const startedAt = num(await bot.getState('started_at'));
  const chat = await bot.getChat(chatId);
  const profile = await bot.resolveProfile(chat);
  const persona = await bot.resolvePersona(chat);
  const day = bot.dayKey();

  const local = bot.localNow();
  const decayed = applyDecay({ warmth: chat.warmth, anchorAt: chat.warmth_anchor, now: t });
  const totals = await repo.getUsageTotals(bot.db);
  const llmToday = await repo.getUsage(bot.db, day, 'llm');
  const initToday = await repo.getUsage(bot.db, day, 'initiative');
  const searchToday = await repo.getUsage(bot.db, day, 'search');

  const lines = [
    'процесс работает: ' + formatDuration(t - num(await bot.getState('process_started_at'))),
    'бот впервые запущен: ' + formatDuration(t - startedAt),
    'пояс: ' + bot.timeZone + (local.fallback ? ' — НЕ РАСПОЗНАН, расчёт идёт по UTC' : ''),
    'профиль: ' + profile.name + ' (' + profile.model + ')',
    'персона: ' + persona.name,
    'warmth: ' + formatWarmth(decayed.warmth) + (decayed.periods > 0 ? ' (с учётом тишины)' : ''),
    'последние слагаемые: ' + deltasText(chat.last_warmth_deltas),
    'сообщений: ' + num(totals.message) +
      ', вызовов LLM: ' + num(totals.llm) +
      ', ошибок: ' + num(totals.error) +
      ', инициатив: ' + num(totals.initiative) +
      ', поисков: ' + num(totals.search),
    'бюджет на сегодня: LLM ' + left(llmToday, tuning.budget.llmCallsPerDay) +
      ', инициативы ' + left(initToday, tuning.initiative.dailyLimit) +
      ', поиски ' + left(searchToday, tuning.search.dailyLimit),
  ];
  return lines.join('\n');
}

// Последние N решений инициативы со всеми числами (B5).
export async function buildInitiativeText(bot, chatId, limit) {
  const rows = await repo.getInitiativeLog(bot.db, chatId, limit);
  if (rows.length === 0) {
    return 'решений пока нет.';
  }
  const d = tuning.initiative.decimals;
  const lines = [];
  for (const row of rows) {
    const parts = [
      '[' + row.local_date + ' ' + row.local_time + '] ' + row.weekday +
        ' тишина ' + Number(row.hours_silence).toFixed(d) + ' ч',
      'база ' + row.base + ', coef ' + row.weekday_coef,
      'штрафы: игнор -' + Number(row.pen_ignore).toFixed(d) + ', повтор -' + Number(row.pen_repeat).toFixed(d),
      'шанс ' + Number(row.chance).toFixed(d) + ', бросок ' + Number(row.roll).toFixed(d),
      '→ ' + row.decision + (row.reason ? ' (' + row.reason + ')' : '') +
        (row.type ? ', тип ' + row.type : '') +
        (row.mode ? ', режим ' + row.mode : '') +
        (row.gap_min === null || row.gap_min === undefined ? '' : ', с прошлой ' + row.gap_min + ' мин'),
    ];
    lines.push(parts.join(' | '));
  }
  return lines.join('\n');
}
