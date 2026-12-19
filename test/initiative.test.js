import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning, initiativeTypes } from '../config/config.js';
import { toLocalParts } from '../core/localtime.js';
import {
  computeInitiative,
  rollInitiative,
  pickInitiativeType,
  toLogRow,
  isNight,
  weekdayCoef,
  nightTicks,
  nightChancePerTick,
} from '../core/initiative.js';

const MSK = 'Europe/Moscow';
const T = tuning.initiative;
const HOUR = tuning.time.hour;
const MINUTE = tuning.time.minute;

function localAt(iso) {
  return toLocalParts(Date.parse(iso), MSK);
}

// Базовый вход: 15:00 МСК, пятница, тишина 3 часа, без штрафов.
function input(overrides) {
  const now = Date.parse('2026-12-11T12:00:00Z');
  return Object.assign(
    {
      now,
      lastUserMessageAt: now - 3 * HOUR,
      local: localAt('2026-12-11T12:00:00Z'),
      pendingIgnores: 0,
      lastType: null,
      candidateType: 'question',
      awaitingReply: false,
      muted: false,
      warmth: 50,
      initiativesToday: 0,
      lastInitiativeAt: null,
    },
    overrides === undefined ? {} : overrides,
  );
}

test('скука: базовая формула без штрафов', () => {
  const r = computeInitiative(input());
  assert.equal(r.mode, 'boredom');
  assert.equal(r.hours, 3);
  assert.equal(r.weekdayCoef, T.weekdayCoef.fri);
  assert.equal(r.penIgnore, 0);
  assert.equal(r.penRepeat, 0);
  // (0.05 + 3 * 0.08) * 1.25 = 0.3625
  assert.ok(Math.abs(r.chance - 0.3625) < 1e-9);
  assert.equal(r.type, 'question');
});

test('каждый день недели даёт свой коэффициент', () => {
  const days = [
    ['2026-12-07T12:00:00Z', 'mon', 0.6],
    ['2026-12-08T12:00:00Z', 'tue', 0.6],
    ['2026-12-09T12:00:00Z', 'wed', 0.9],
    ['2026-12-10T12:00:00Z', 'thu', 0.9],
    ['2026-12-11T12:00:00Z', 'fri', 1.25],
    ['2026-12-12T12:00:00Z', 'sat', 1.4],
    ['2026-12-13T12:00:00Z', 'sun', 1.1],
  ];
  for (const [iso, key, coef] of days) {
    const now = Date.parse(iso);
    const local = localAt(iso);
    assert.equal(local.weekday, key);
    assert.equal(weekdayCoef(local), coef);
    const r = computeInitiative(input({ now, local, lastUserMessageAt: now - 2 * HOUR }));
    const expected = (T.base + 2 * T.perHour) * coef;
    assert.ok(Math.abs(r.chance - expected) < 1e-9, key + ': ' + r.chance + ' != ' + expected);
  }
});

test('потолок 0.90 не пробивается', () => {
  const r = computeInitiative(input({ lastUserMessageAt: input().now - 100 * HOUR }));
  assert.equal(r.chance, T.maxChance);
});

test('все штрафы вместе: считаются отдельно и уводят шанс в 0', () => {
  const now = Date.parse('2026-12-09T12:00:00Z'); // среда, coef 0.9
  const r = computeInitiative(
    input({
      now,
      local: localAt('2026-12-09T12:00:00Z'),
      lastUserMessageAt: now - 5 * HOUR,
      pendingIgnores: 2,
      lastType: 'question',
      candidateType: 'question',
    }),
  );
  assert.equal(r.penIgnore, 2 * T.ignorePenalty);
  assert.equal(r.penRepeat, T.repeatTypePenalty);
  // (0.05 + 0.4) * 0.9 = 0.405; 0.405 - 0.6 - 0.4 < 0 -> 0
  assert.equal(r.chance, T.minChance);
});

test('штраф за повтор типа не применяется к другому типу', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const r = computeInitiative(
    input({
      now,
      local: localAt('2026-12-09T12:00:00Z'),
      lastUserMessageAt: now - 5 * HOUR,
      pendingIgnores: 0,
      lastType: 'question',
      candidateType: 'thought',
    }),
  );
  assert.equal(r.penRepeat, 0);
  assert.ok(Math.abs(r.chance - 0.405) < 1e-9);
});

test('штраф за повтор типа вычитается', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const r = computeInitiative(
    input({
      now,
      local: localAt('2026-12-09T12:00:00Z'),
      lastUserMessageAt: now - 5 * HOUR,
      lastType: 'thought',
      candidateType: 'thought',
    }),
  );
  assert.equal(r.penRepeat, T.repeatTypePenalty);
  assert.ok(Math.abs(r.chance - (0.405 - T.repeatTypePenalty)) < 1e-9);
});

test('один игнор подряд вычитает 0.30', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const r = computeInitiative(
    input({
      now,
      local: localAt('2026-12-09T12:00:00Z'),
      lastUserMessageAt: now - 5 * HOUR,
      pendingIgnores: 1,
    }),
  );
  assert.equal(r.penIgnore, T.ignorePenalty);
  assert.ok(Math.abs(r.chance - (0.405 - T.ignorePenalty)) < 1e-9);
});

test('ночь 01:00–09:00: только «не спится», шанс пересчитан на тик', () => {
  const night = localAt('2026-12-11T22:30:00Z'); // 01:30 МСК
  assert.equal(night.hour, 1);
  assert.equal(isNight(night), true);
  const r = computeInitiative(input({ local: night }));
  assert.equal(r.mode, 'night');
  assert.equal(r.type, 'insomnia');
  assert.equal(r.chance, nightChancePerTick());
  assert.equal(r.penIgnore, 0);
  assert.equal(r.penRepeat, 0);
});

test('ночной шанс 1% — это за ВСЮ ночь, а не за тик', () => {
  const ticks = nightTicks();
  // 8 часов ночи при тике раз в 5 минут.
  assert.equal(ticks, 96);

  const perTick = nightChancePerTick();
  assert.ok(perTick > 0 && perTick < T.nightChance, 'на тик меньше, чем на ночь');

  // Суммарная вероятность хотя бы одного сообщения за ночь.
  const perNight = 1 - Math.pow(1 - perTick, ticks);
  assert.ok(Math.abs(perNight - T.nightChance) < 1e-9, 'за ночь ' + perNight);

  // Старое поведение (1% на тик) давало бы больше половины за ночь.
  const oldBehaviour = 1 - Math.pow(1 - T.nightChance, ticks);
  assert.ok(oldBehaviour > 0.5);
});

test('если ночь короче одного тика — шанс не делится', () => {
  const saved = tuning.initiative.tickIntervalMinutes;
  tuning.initiative.tickIntervalMinutes = saved * 1000;
  try {
    assert.equal(nightChancePerTick(), T.nightChance);
  } finally {
    tuning.initiative.tickIntervalMinutes = saved;
  }
});

test('ночь НЕ обходит запрет первых 5 минут тишины', () => {
  const night = localAt('2026-12-11T22:30:00Z'); // 01:30 МСК
  const atZero = computeInitiative(input({ local: night, lastUserMessageAt: input().now }));
  assert.equal(atZero.reason, 'too_soon');
  assert.equal(atZero.chance, 0);

  const fourMin = computeInitiative(
    input({ local: night, lastUserMessageAt: input().now - 4 * MINUTE }),
  );
  assert.equal(fourMin.reason, 'too_soon');
  assert.equal(fourMin.chance, 0);

  // После 5 минут ночной шанс вступает в силу.
  const sixMin = computeInitiative(
    input({ local: night, lastUserMessageAt: input().now - 6 * MINUTE }),
  );
  assert.equal(sixMin.mode, 'night');
  assert.ok(sixMin.chance > 0);
});

test('границы ночи: 00:59 и 09:00 — не ночь', () => {
  assert.equal(isNight(localAt('2026-12-11T21:59:00Z')), false); // 00:59
  assert.equal(isNight(localAt('2026-12-11T22:00:00Z')), true); // 01:00
  assert.equal(isNight(localAt('2026-12-12T05:59:00Z')), true); // 08:59
  assert.equal(isNight(localAt('2026-12-12T06:00:00Z')), false); // 09:00
});

test('горячее окно 5–10 мин: шанс hot_window', () => {
  const base = input();
  const hot = computeInitiative(input({ lastUserMessageAt: base.now - 6 * MINUTE }));
  assert.equal(hot.mode, 'hot');
  assert.equal(hot.chance, T.hotChance);
});

test('горячее окно: границы 5 и 10 минут', () => {
  const base = input();
  const atStart = computeInitiative(input({ lastUserMessageAt: base.now - T.hotWindowStartMs }));
  const atEnd = computeInitiative(input({ lastUserMessageAt: base.now - T.hotWindowEndMs }));
  const before = computeInitiative(input({ lastUserMessageAt: base.now - T.hotWindowStartMs + 1 }));
  assert.equal(atStart.mode, 'hot');
  assert.equal(atEnd.mode, 'hot');
  assert.equal(before.reason, 'too_soon');
});

test('в горячем окне не пишем вдогонку, если бот уже ждёт ответа', () => {
  const base = input();
  const r = computeInitiative(
    input({ lastUserMessageAt: base.now - 6 * MINUTE, awaitingReply: true }),
  );
  assert.equal(r.reason, 'awaiting_reply');
  assert.equal(r.chance, 0);
});

test('10–30 минут тишины: скука ещё не копится', () => {
  const base = input();
  const r = computeInitiative(input({ lastUserMessageAt: base.now - 11 * MINUTE }));
  assert.equal(r.reason, 'not_bored_yet');
  const atStart = computeInitiative(input({ lastUserMessageAt: base.now - T.boredomStartMs }));
  assert.equal(atStart.mode, 'boredom');
});

test('меньше 5 минут: слишком рано', () => {
  const base = input();
  const r = computeInitiative(input({ lastUserMessageAt: base.now - MINUTE }));
  assert.equal(r.reason, 'too_soon');
});

test('mute, холодный warmth, дневной лимит и отсутствие истории', () => {
  assert.equal(computeInitiative(input({ muted: true })).reason, 'muted');
  assert.equal(computeInitiative(input({ warmth: tuning.warmth.coldThreshold - 1 })).reason, 'cold');
  assert.equal(computeInitiative(input({ warmth: tuning.warmth.coldThreshold })).reason, null);
  assert.equal(computeInitiative(input({ initiativesToday: T.dailyLimit })).reason, 'daily_limit');
  assert.equal(computeInitiative(input({ lastUserMessageAt: null })).reason, 'no_history');
});

test('min_gap: инициатива не чаще раза в 45 минут', () => {
  const base = input();
  const recent = computeInitiative(
    input({ lastInitiativeAt: base.now - T.minGapMs + 1 }),
  );
  assert.equal(recent.reason, 'min_gap');
  assert.equal(recent.chance, 0);

  const exactly = computeInitiative(input({ lastInitiativeAt: base.now - T.minGapMs }));
  assert.notEqual(exactly.reason, 'min_gap');
  assert.equal(exactly.mode, 'boredom');

  const longAgo = computeInitiative(input({ lastInitiativeAt: base.now - 10 * HOUR }));
  assert.notEqual(longAgo.reason, 'min_gap');
});

test('min_gap действует и ночью, и в горячем окне', () => {
  const base = input();
  const hot = computeInitiative(
    input({ lastUserMessageAt: base.now - 6 * MINUTE, lastInitiativeAt: base.now - MINUTE }),
  );
  assert.equal(hot.reason, 'min_gap');

  const night = localAt('2026-12-11T22:30:00Z');
  const nightResult = computeInitiative(
    input({ local: night, lastInitiativeAt: base.now - MINUTE }),
  );
  assert.equal(nightResult.reason, 'min_gap');
});

test('boredom при awaiting_reply: не блокирует, а гасит штрафом игнора', () => {
  const base = input();
  // Бот ждёт ответа, но тишина уже 3 часа — ветка скуки.
  const r = computeInitiative(
    input({ lastUserMessageAt: base.now - 3 * HOUR, awaitingReply: true, pendingIgnores: 1 }),
  );
  assert.equal(r.mode, 'boredom');
  assert.equal(r.reason, null, 'инициатива разрешена');
  assert.equal(r.penIgnore, T.ignorePenalty);
  assert.ok(r.chance > 0);
});

test('строка лога содержит gap_min', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const local = localAt('2026-12-11T12:00:00Z');
  const computed = computeInitiative(input());
  const roll = rollInitiative(computed, () => 0.99);
  const row = toLogRow(now, '42', computed, roll, local, 50, now - 60 * MINUTE);
  assert.equal(row.gap_min, 60);

  const first = toLogRow(now, '42', computed, roll, local, 50, null);
  assert.equal(first.gap_min, null);
});

test('бросок: меньше шанса — fire, больше — skip', () => {
  const computed = computeInitiative(input());
  assert.equal(rollInitiative(computed, () => 0.1).decision, 'fire');
  const skipped = rollInitiative(computed, () => 0.9);
  assert.equal(skipped.decision, 'skip');
  assert.equal(skipped.reason, 'roll_failed');
});

test('бросок не нужен, если причина skip уже известна', () => {
  const computed = computeInitiative(input({ muted: true }));
  const roll = rollInitiative(computed, () => 0);
  assert.equal(roll.decision, 'skip');
  assert.equal(roll.reason, 'muted');
});

test('кандидат типа никогда не «не спится»', () => {
  for (const value of [0, 0.25, 0.5, 0.75, 0.999]) {
    const type = pickInitiativeType(() => value, initiativeTypes);
    assert.notEqual(type, 'insomnia');
    assert.ok(initiativeTypes.includes(type));
  }
});

test('строка initiative_log содержит все числа тика', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const local = localAt('2026-12-11T12:00:00Z');
  const computed = computeInitiative(input({ pendingIgnores: 1, lastType: 'question', candidateType: 'question' }));
  const roll = rollInitiative(computed, () => 0.5);
  const row = toLogRow(now, '42', computed, roll, local, 55);
  assert.equal(row.chat_id, '42');
  assert.equal(row.ts, now);
  assert.equal(row.local_time, '15:00');
  assert.equal(row.local_date, '2026-12-11');
  assert.equal(row.weekday, 'fri');
  assert.equal(row.hours_silence, 3);
  assert.equal(row.base, T.base);
  assert.equal(row.weekday_coef, T.weekdayCoef.fri);
  assert.equal(row.pen_ignore, T.ignorePenalty);
  assert.equal(row.pen_repeat, T.repeatTypePenalty);
  assert.equal(row.chance, 0);
  assert.equal(row.decision, 'skip');
  assert.equal(row.reason, 'roll_failed');
  assert.equal(row.warmth, 55);
});
