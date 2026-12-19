import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toLocalParts, localDayKey } from '../core/localtime.js';

const MSK = 'Europe/Moscow';

test('переход через полночь: UTC-пятница, а локально уже суббота', () => {
  const local = toLocalParts(Date.parse('2026-12-11T21:30:00Z'), MSK);
  assert.equal(local.dateKey, '2026-12-12');
  assert.equal(local.hm, '00:30');
  assert.equal(local.hour, 0);
  assert.equal(local.weekday, 'sat');
  assert.equal(local.fallback, false);
});

test('тот же момент в UTC остаётся пятницей — коэффициенты считаются по локальной дате', () => {
  const utc = toLocalParts(Date.parse('2026-12-11T21:30:00Z'), 'UTC');
  assert.equal(utc.dateKey, '2026-12-11');
  assert.equal(utc.weekday, 'fri');
  assert.equal(utc.hour, 21);
});

test('полдень по Москве', () => {
  const local = toLocalParts(Date.parse('2026-12-11T09:00:00Z'), MSK);
  assert.equal(local.hm, '12:00');
  assert.equal(local.hour, 12);
  assert.equal(local.weekday, 'fri');
  assert.equal(local.year, 2026);
  assert.equal(local.month, 12);
  assert.equal(local.day, 11);
});

test('граница ночного окна: 00:59 и 01:00', () => {
  const before = toLocalParts(Date.parse('2026-12-11T21:59:00Z'), MSK);
  const after = toLocalParts(Date.parse('2026-12-11T22:00:00Z'), MSK);
  assert.equal(before.hour, 0);
  assert.equal(after.hour, 1);
  assert.equal(after.dateKey, '2026-12-12');
});

test('неизвестный пояс не роняет: отдаём UTC и помечаем fallback', () => {
  const local = toLocalParts(Date.parse('2026-12-11T12:00:00Z'), 'Mars/Olympus');
  assert.equal(local.fallback, true);
  assert.equal(local.hour, 12);
  assert.equal(local.weekday, 'fri');
});

test('localDayKey считает день по локальному поясу', () => {
  assert.equal(localDayKey(Date.parse('2026-12-11T21:30:00Z'), MSK), '2026-12-12');
  assert.equal(localDayKey(Date.parse('2026-12-11T21:30:00Z'), 'UTC'), '2026-12-11');
});
