// B6 — warmth 0..100. Считается без вызова LLM, только по БД и времени.
// Чистый модуль: все константы из config.tuning.warmth.
import { tuning } from '../config/config.js';

export function clampWarmth(value) {
  const W = tuning.warmth;
  return Math.min(W.max, Math.max(W.min, value));
}

// Decay: -1 за каждые 6 ч тишины, но только к базе (50).
// anchorAt — момент, от которого копится тишина; остаток периода не теряется.
export function applyDecay(input) {
  const { warmth, anchorAt, now } = input;
  const W = tuning.warmth;
  const periods = Math.floor((now - anchorAt) / W.decayPeriodMs);
  if (periods <= 0) {
    return { warmth, anchorAt, delta: 0, periods: 0 };
  }
  const steps = periods * W.decayStep;
  let next = warmth;
  if (warmth > W.base) {
    next = Math.max(W.base, warmth - steps);
  } else if (warmth < W.base) {
    next = Math.min(W.base, warmth + steps);
  }
  return {
    warmth: clampWarmth(next),
    anchorAt: anchorAt + periods * W.decayPeriodMs,
    delta: next - warmth,
    periods,
  };
}

// Полный пересчёт при сообщении пользователя.
// Возвращает новое значение, список слагаемых (для /status) и серию коротких сообщений.
export function computeWarmthUpdate(input) {
  const { warmth, anchorAt, now, replyDelayMs, charCount, awaitingReply, shortStreak } = input;
  const W = tuning.warmth;
  const deltas = [];

  const decayed = applyDecay({ warmth, anchorAt, now });
  if (decayed.delta !== 0) {
    deltas.push({ label: 'тишина', value: decayed.delta });
  }
  let value = decayed.warmth;
  let streak = shortStreak === null || shortStreak === undefined ? 0 : shortStreak;

  // Скорость ответа.
  if (replyDelayMs !== null && replyDelayMs !== undefined) {
    let speedDelta = W.verySlowDelta;
    let label = 'ответ дольше часа';
    if (replyDelayMs < W.fastReplyMs) {
      speedDelta = W.fastDelta;
      label = 'быстрый ответ';
    } else if (replyDelayMs < W.mediumReplyMs) {
      speedDelta = W.mediumDelta;
      label = 'ответ за 2–10 мин';
    } else if (replyDelayMs <= W.slowReplyMs) {
      // ТЗ: штраф начинается при «> 60 мин», поэтому ровно 60 — ещё 0.
      speedDelta = W.slowDelta;
      label = 'ответ за 10–60 мин';
    }
    deltas.push({ label, value: speedDelta });
    value += speedDelta;
  }

  // Длина сообщения.
  if (charCount >= W.longChars) {
    deltas.push({ label: 'длинное сообщение', value: W.longDelta });
    value += W.longDelta;
    streak = 0;
  } else if (awaitingReply) {
    // Короткий ответ на вопрос бота: без штрафа, но и серию «без вопроса»
    // он разрывает — иначе три коротких сообщения подряд посчитаются
    // подряд идущими, хотя между ними был вопрос.
    deltas.push({ label: 'короткое, бот спрашивал', value: 0 });
    streak = 0;
  } else {
    streak += 1;
    if (streak >= W.shortStreakLimit) {
      deltas.push({
        label: 'коротких подряд: ' + W.shortStreakLimit,
        value: W.shortStreakDelta,
      });
      value += W.shortStreakDelta;
      streak = 0;
    }
  }

  return {
    warmth: clampWarmth(value),
    deltas,
    shortStreak: streak,
    anchorAt: decayed.anchorAt,
  };
}

// Какой режим подсказки включить в системный промпт.
export function warmthHint(warmth) {
  const W = tuning.warmth;
  if (warmth > W.warmThreshold) {
    return 'warm';
  }
  if (warmth < W.coldThreshold) {
    return 'cold';
  }
  return 'neutral';
}

// Инициатива чату запрещена при холодном warmth.
export function initiativeBlocked(warmth) {
  return warmth < tuning.warmth.coldThreshold;
}

export function formatWarmth(value) {
  return Number(value).toFixed(tuning.warmth.decimals);
}
