// S1 — привязка владельца: constant-time сравнение, rate limit, формат кода.
// Чистый модуль: крипто-рандом приходит снаружи (адаптер), здесь только логика.
import { tuning } from '../config/config.js';
import { toHex } from './bytes.js';

// Сравнение строк за постоянное время: длина не подсказывает, где ошибка.
export function constantTimeEqual(a, b) {
  const left = String(a === null || a === undefined ? '' : a);
  const right = String(b === null || b === undefined ? '' : b);
  const maxLen = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < maxLen; i += 1) {
    const l = i < left.length ? left.charCodeAt(i) : 0;
    const r = i < right.length ? right.charCodeAt(i) : 0;
    diff |= l ^ r;
  }
  return diff === 0;
}

// Байты от крипто-рандома -> hex-строка кода (>= 32 символов).
export function formatBindCode(bytes) {
  return toHex(bytes);
}

// Проверка лимита попыток. record = { count, windowStart } или null.
export function evaluateRateLimit(record, now) {
  const B = tuning.bind;
  const current =
    record && typeof record === 'object' && typeof record.count === 'number'
      ? record
      : { count: 0, windowStart: now };
  if (now - current.windowStart >= B.windowMs) {
    // Окно прошло — счётчик сбрасывается.
    return { allowed: true, record: { count: 0, windowStart: now } };
  }
  return { allowed: current.count < B.maxAttempts, record: current };
}

// Засчитать неудачную попытку.
export function registerFailure(record, now) {
  return { count: record.count + 1, windowStart: record.windowStart };
}
