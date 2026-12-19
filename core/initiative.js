// B4/B5 — инициатива: формула шанса, штрафы, решение и строка для initiative_log.
// Чистый модуль: все числа берутся из config.tuning, случайность приходит снаружи.
import { tuning } from '../config/config.js';

// Ночь по ЛОКАЛЬНОМУ часу.
export function isNight(local) {
  const T = tuning.initiative;
  return local.hour >= T.nightStartHour && local.hour < T.nightEndHour;
}

// Сколько тиков cron приходится на ночное окно.
export function nightTicks() {
  const T = tuning.initiative;
  const minutesPerHour = tuning.time.hour / tuning.time.minute;
  const nightMinutes = (T.nightEndHour - T.nightStartHour) * minutesPerHour;
  return nightMinutes / T.tickIntervalMinutes;
}

// Шанс «не спится» в конфиге задан НА ВСЮ НОЧЬ (иначе за ночь из ~96 тиков
// набиралось бы больше половины вероятности). На один тик пересчитываем так,
// чтобы суммарная вероятность за ночь равнялась nightChance.
export function nightChancePerTick() {
  const ticks = nightTicks();
  if (!(ticks > 1)) {
    return tuning.initiative.nightChance;
  }
  return 1 - Math.pow(1 - tuning.initiative.nightChance, 1 / ticks);
}

// Коэффициент дня недели по ЛОКАЛЬНОЙ дате.
export function weekdayCoef(local) {
  const coef = tuning.initiative.weekdayCoef[local.weekday];
  return typeof coef === 'number' ? coef : 0;
}

// Округление для логов (без магических чисел: точность приходит аргументом).
export function round(value, decimals) {
  return Number(Number(value).toFixed(decimals));
}

// Кандидат типа инициативы: случайный из «дневных» типов (insomnia только ночью).
export function pickInitiativeType(random, types) {
  const candidates = types.filter((type) => type !== 'insomnia');
  const index = Math.min(candidates.length - 1, Math.floor(random() * candidates.length));
  return candidates[index];
}

// Считает все числа тика. Возвращает разбор, который пишется в initiative_log.
export function computeInitiative(input) {
  const {
    now,
    lastUserMessageAt,
    local,
    pendingIgnores,
    lastType,
    candidateType,
    awaitingReply,
    muted,
    warmth,
    initiativesToday,
    lastInitiativeAt,
  } = input;

  const T = tuning.initiative;
  const result = {
    hours: 0,
    base: T.base,
    weekdayCoef: weekdayCoef(local),
    penIgnore: 0,
    penRepeat: 0,
    chance: 0,
    mode: 'none',
    reason: null,
    type: null,
  };

  if (lastUserMessageAt === null || lastUserMessageAt === undefined) {
    result.reason = 'no_history';
    return result;
  }

  const silenceMs = now - lastUserMessageAt;
  result.hours = silenceMs / tuning.time.hour;

  if (muted) {
    result.reason = 'muted';
    return result;
  }
  if (warmth !== null && warmth !== undefined && warmth < tuning.warmth.coldThreshold) {
    result.reason = 'cold';
    return result;
  }
  if (initiativesToday >= T.dailyLimit) {
    result.reason = 'daily_limit';
    return result;
  }

  // Не чаще одной инициативы за minGapMs на чат: иначе бот «долбит».
  if (
    lastInitiativeAt !== null &&
    lastInitiativeAt !== undefined &&
    now - lastInitiativeAt < T.minGapMs
  ) {
    result.reason = 'min_gap';
    return result;
  }

  // «Меньше 5 минут — не пишем» действует во всех режимах, включая ночь:
  // ночной шанс не должен обходить этот запрет.
  if (silenceMs < T.hotWindowStartMs) {
    result.reason = 'too_soon';
    return result;
  }

  if (isNight(local)) {
    result.mode = 'night';
    result.type = 'insomnia';
    result.chance = nightChancePerTick();
    return result;
  }

  if (silenceMs <= T.hotWindowEndMs) {
    if (awaitingReply) {
      // Бот уже задал вопрос и ответа нет — вдогонку не пишем.
      result.reason = 'awaiting_reply';
      return result;
    }
    result.mode = 'hot';
    result.type = candidateType;
    result.chance = T.hotChance;
    return result;
  }

  if (silenceMs < T.boredomStartMs) {
    result.reason = 'not_bored_yet';
    return result;
  }

  result.mode = 'boredom';
  result.type = candidateType;
  // Осознанно: в ветке скуки awaiting_reply НЕ блокирует инициативу.
  // По ТЗ повтор разрешён, гасится он штрафом за игнор (penIgnore) и
  // минимальным интервалом (min_gap), а не жёстким запретом.
  result.penIgnore = (pendingIgnores === null || pendingIgnores === undefined ? 0 : pendingIgnores) * T.ignorePenalty;
  result.penRepeat = candidateType === lastType ? T.repeatTypePenalty : 0;

  const raw =
    (T.base + result.hours * T.perHour) * result.weekdayCoef - result.penIgnore - result.penRepeat;
  result.chance = Math.min(T.maxChance, Math.max(T.minChance, raw));
  return result;
}

// Бросок кубика по уже посчитанному шансу.
export function rollInitiative(computed, random) {
  const roll = random();
  if (computed.reason !== null) {
    return { decision: 'skip', reason: computed.reason, roll };
  }
  if (roll < computed.chance) {
    return { decision: 'fire', reason: null, roll };
  }
  return { decision: 'skip', reason: 'roll_failed', roll };
}

// Строка для таблицы initiative_log (B5 — наблюдаемость).
export function toLogRow(now, chatId, computed, roll, local, warmth, lastInitiativeAt) {
  const decimals = tuning.initiative.decimals;
  const gapMinutes =
    lastInitiativeAt === null || lastInitiativeAt === undefined
      ? null
      : round((now - lastInitiativeAt) / tuning.time.minute, decimals);
  return {
    ts: now,
    chat_id: String(chatId),
    local_time: local.hm,
    local_date: local.dateKey,
    weekday: local.weekday,
    hours_silence: round(computed.hours, decimals),
    base: computed.base,
    weekday_coef: computed.weekdayCoef,
    pen_ignore: round(computed.penIgnore, decimals),
    pen_repeat: round(computed.penRepeat, decimals),
    chance: round(computed.chance, decimals),
    roll: round(roll.roll, decimals),
    decision: roll.decision,
    reason: roll.reason,
    type: computed.type,
    mode: computed.mode,
    warmth: warmth === null || warmth === undefined ? null : round(warmth, decimals),
    gap_min: gapMinutes,
  };
}
