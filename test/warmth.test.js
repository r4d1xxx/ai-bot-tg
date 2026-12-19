import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning } from '../config/config.js';
import {
  computeWarmthUpdate,
  applyDecay,
  clampWarmth,
  warmthHint,
  initiativeBlocked,
  formatWarmth,
} from '../core/warmth.js';

const W = tuning.warmth;
const MINUTE = tuning.time.minute;
const HOUR = tuning.time.hour;
const NOW = Date.parse('2026-12-11T12:00:00Z');

// Вход без decay: anchor = now, поэтому тишина не влияет.
function input(overrides) {
  return Object.assign(
    {
      warmth: W.base,
      anchorAt: NOW,
      now: NOW,
      replyDelayMs: null,
      charCount: 10,
      awaitingReply: false,
      shortStreak: 0,
    },
    overrides === undefined ? {} : overrides,
  );
}

function deltaOf(result, label) {
  const found = result.deltas.find((item) => item.label === label);
  return found === undefined ? null : found.value;
}

test('скорость ответа: все четыре ветки', () => {
  const fast = computeWarmthUpdate(input({ replyDelayMs: W.fastReplyMs - 1 }));
  assert.equal(fast.warmth, W.base + W.fastDelta);

  const medium = computeWarmthUpdate(input({ replyDelayMs: W.fastReplyMs }));
  assert.equal(medium.warmth, W.base + W.mediumDelta);

  const slow = computeWarmthUpdate(input({ replyDelayMs: W.mediumReplyMs }));
  assert.equal(slow.warmth, W.base + W.slowDelta);

  // ТЗ: штраф при «> 60 мин», значит проверяем на 1 мс больше границы.
  const verySlow = computeWarmthUpdate(input({ replyDelayMs: W.slowReplyMs + 1 }));
  assert.equal(verySlow.warmth, W.base + W.verySlowDelta);
});

test('границы скорости: 2, 10 и 60 минут', () => {
  assert.equal(computeWarmthUpdate(input({ replyDelayMs: 2 * MINUTE - 1 })).warmth, W.base + 5);
  assert.equal(computeWarmthUpdate(input({ replyDelayMs: 2 * MINUTE })).warmth, W.base + 2);
  assert.equal(computeWarmthUpdate(input({ replyDelayMs: 10 * MINUTE - 1 })).warmth, W.base + 2);
  assert.equal(computeWarmthUpdate(input({ replyDelayMs: 10 * MINUTE })).warmth, W.base + 0);
  assert.equal(computeWarmthUpdate(input({ replyDelayMs: 60 * MINUTE - 1 })).warmth, W.base + 0);
  // ТЗ: штраф при «> 60 мин», поэтому ровно 60 минут — ещё 0.
  assert.equal(computeWarmthUpdate(input({ replyDelayMs: 60 * MINUTE })).warmth, W.base);
  assert.equal(computeWarmthUpdate(input({ replyDelayMs: 60 * MINUTE + 1 })).warmth, W.base - 3);
});

test('длинное сообщение даёт +4 и сбрасывает серию коротких', () => {
  const r = computeWarmthUpdate(input({ charCount: W.longChars, shortStreak: 2 }));
  assert.equal(r.warmth, W.base + W.longDelta);
  assert.equal(r.shortStreak, 0);
});

test('граница длины: 49 и 50 символов', () => {
  assert.equal(computeWarmthUpdate(input({ charCount: W.longChars - 1 })).warmth, W.base);
  assert.equal(computeWarmthUpdate(input({ charCount: W.longChars })).warmth, W.base + W.longDelta);
});

test('короткое сообщение при вопросе бота: 0 и серия обнуляется', () => {
  const r = computeWarmthUpdate(input({ charCount: 10, awaitingReply: true, shortStreak: 2 }));
  assert.equal(r.warmth, W.base);
  // Серия «коротких без вопроса» разрывается: между ними был вопрос бота.
  assert.equal(r.shortStreak, 0);
  assert.equal(deltaOf(r, 'короткое, бот спрашивал'), 0);
});

test('вопрос бота не даёт накопить три коротких «подряд»', () => {
  let streak = 0;
  const seen = [];
  for (const awaiting of [false, false, true, false]) {
    const r = computeWarmthUpdate(
      input({ charCount: 10, awaitingReply: awaiting, shortStreak: streak }),
    );
    streak = r.shortStreak;
    seen.push({ awaiting, warmth: r.warmth, streak });
  }
  // Четыре коротких, но два первых разделены вопросом: штрафа быть не должно.
  assert.equal(seen[3].warmth, W.base, 'штраф не должен сработать');
  assert.equal(seen[3].streak, 1);
});

test('три коротких подряд без вопроса бота: -5 на третьем', () => {
  const first = computeWarmthUpdate(input({ charCount: 10 }));
  assert.equal(first.warmth, W.base);
  assert.equal(first.shortStreak, 1);

  const second = computeWarmthUpdate(input({ charCount: 10, shortStreak: first.shortStreak }));
  assert.equal(second.warmth, W.base);
  assert.equal(second.shortStreak, 2);

  const third = computeWarmthUpdate(input({ charCount: 10, shortStreak: second.shortStreak }));
  assert.equal(third.warmth, W.base + W.shortStreakDelta);
  assert.equal(third.shortStreak, 0);
});

test('decay: -1 за каждые 6 часов тишины к базе 50', () => {
  const six = applyDecay({ warmth: 80, anchorAt: NOW, now: NOW + 6 * HOUR });
  assert.equal(six.warmth, 79);
  assert.equal(six.periods, 1);

  const twelve = applyDecay({ warmth: 80, anchorAt: NOW, now: NOW + 12 * HOUR });
  assert.equal(twelve.warmth, 78);
  assert.equal(twelve.periods, 2);
});

test('decay: остаток периода не теряется', () => {
  const r = applyDecay({ warmth: 80, anchorAt: NOW, now: NOW + 6 * HOUR + 2 * HOUR });
  assert.equal(r.warmth, 79);
  assert.equal(r.anchorAt, NOW + 6 * HOUR);
});

test('decay: ниже базы warmth растёт к 50, на базе не меняется', () => {
  const below = applyDecay({ warmth: 40, anchorAt: NOW, now: NOW + 6 * HOUR });
  assert.equal(below.warmth, 41);

  const atBase = applyDecay({ warmth: W.base, anchorAt: NOW, now: NOW + 12 * HOUR });
  assert.equal(atBase.warmth, W.base);

  const notYet = applyDecay({ warmth: 80, anchorAt: NOW, now: NOW + 5 * HOUR });
  assert.equal(notYet.warmth, 80);
  assert.equal(notYet.periods, 0);
});

test('decay не пробивает базу снизу и сверху', () => {
  assert.equal(applyDecay({ warmth: 51, anchorAt: NOW, now: NOW + 60 * HOUR }).warmth, W.base);
  assert.equal(applyDecay({ warmth: 49, anchorAt: NOW, now: NOW + 60 * HOUR }).warmth, W.base);
});

test('clamp: 0..100', () => {
  assert.equal(clampWarmth(-10), W.min);
  assert.equal(clampWarmth(150), W.max);
  assert.equal(clampWarmth(50), 50);
});

test('clamp в полном пересчёте', () => {
  const high = computeWarmthUpdate(input({ warmth: 99, replyDelayMs: MINUTE, charCount: 100 }));
  assert.equal(high.warmth, W.max);
  const low = computeWarmthUpdate(input({ warmth: 1, replyDelayMs: 2 * HOUR, charCount: 10, shortStreak: 2 }));
  assert.equal(low.warmth, W.min);
});

test('decay попадает в слагаемые', () => {
  const r = computeWarmthUpdate(
    input({ warmth: 80, anchorAt: NOW - 6 * HOUR, now: NOW, charCount: 10, awaitingReply: true }),
  );
  assert.equal(deltaOf(r, 'тишина'), -1);
  assert.equal(r.warmth, 79);
});

test('подсказки промпта: границы 70 и 35', () => {
  assert.equal(warmthHint(W.warmThreshold), 'neutral');
  assert.equal(warmthHint(W.warmThreshold + 1), 'warm');
  assert.equal(warmthHint(W.coldThreshold), 'neutral');
  assert.equal(warmthHint(W.coldThreshold - 1), 'cold');
});

test('холодный warmth запрещает инициативу', () => {
  assert.equal(initiativeBlocked(W.coldThreshold - 1), true);
  assert.equal(initiativeBlocked(W.coldThreshold), false);
});

test('формат значения', () => {
  assert.equal(formatWarmth(50), '50.0');
});
