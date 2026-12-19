import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning } from '../config/config.js';
import { constantTimeEqual, formatBindCode, evaluateRateLimit, registerFailure } from '../core/bind.js';

const B = tuning.bind;

test('constant-time сравнение: равные строки', () => {
  assert.equal(constantTimeEqual('abc123', 'abc123'), true);
  assert.equal(constantTimeEqual('', ''), true);
});

test('constant-time сравнение: разные строки и разная длина', () => {
  assert.equal(constantTimeEqual('abc123', 'abc124'), false);
  assert.equal(constantTimeEqual('abc', 'abcd'), false);
  assert.equal(constantTimeEqual('', 'x'), false);
  assert.equal(constantTimeEqual(null, undefined), true);
  assert.equal(constantTimeEqual(null, 'x'), false);
});

test('код привязки: hex и длина >= 32 символов', () => {
  const bytes = new Uint8Array(B.codeBytes);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = i * 7;
  }
  const code = formatBindCode(bytes);
  assert.match(code, /^[0-9a-f]+$/);
  assert.ok(code.length >= 32, 'длина кода ' + code.length);
  assert.equal(code.length, B.codeBytes * 2);
  assert.equal(code.slice(0, 2), '00');
});

test('rate limit: первые 5 попыток разрешены', () => {
  const now = 1000;
  let record = null;
  for (let attempt = 1; attempt <= B.maxAttempts; attempt += 1) {
    const check = evaluateRateLimit(record, now);
    assert.equal(check.allowed, true, 'попытка ' + attempt);
    record = registerFailure(check.record, now);
    assert.equal(record.count, attempt);
  }
});

test('rate limit: 6-я попытка за окно заблокирована', () => {
  const now = 1000;
  let record = null;
  for (let attempt = 1; attempt <= B.maxAttempts; attempt += 1) {
    const check = evaluateRateLimit(record, now);
    record = registerFailure(check.record, now);
  }
  const sixth = evaluateRateLimit(record, now);
  assert.equal(sixth.allowed, false);
});

test('rate limit: через окно 10 минут счётчик сбрасывается', () => {
  const now = 1000;
  let record = { count: B.maxAttempts, windowStart: now };
  const inside = evaluateRateLimit(record, now + B.windowMs - 1);
  assert.equal(inside.allowed, false);

  const after = evaluateRateLimit(record, now + B.windowMs);
  assert.equal(after.allowed, true);
  assert.equal(after.record.count, 0);
  assert.equal(after.record.windowStart, now + B.windowMs);
});

test('rate limit: мусор вместо записи не роняет', () => {
  const check = evaluateRateLimit('что-то', 500);
  assert.equal(check.allowed, true);
  assert.equal(check.record.count, 0);
});

// --- усиление: сравнение должно проходить ВСЮ строку, а не выходить раньше
test('constant-time: читает все символы независимо от позиции несовпадения', () => {
  // Перехватываем charCodeAt на прототипе: так видно, сколько символов
  // реально прочитала реализация. Подмена прототипа восстанавливается.
  const original = String.prototype.charCodeAt;
  let reads = 0;

  function countReads(fn) {
    reads = 0;
    String.prototype.charCodeAt = function patched(index) {
      reads += 1;
      return original.call(this, index);
    };
    try {
      return fn();
    } finally {
      String.prototype.charCodeAt = original;
    }
  }

  const a = 'x'.repeat(63) + 'A';
  const b = 'x'.repeat(63) + 'B'; // различие в ПОСЛЕДНЕМ символе
  const lastDiffResult = countReads(() => constantTimeEqual(a, b));
  const readsLast = reads;

  const c = 'A' + 'x'.repeat(63);
  const d = 'B' + 'x'.repeat(63); // различие в ПЕРВОМ символе
  const firstDiffResult = countReads(() => constantTimeEqual(c, d));
  const readsFirst = reads;

  assert.equal(lastDiffResult, false);
  assert.equal(firstDiffResult, false);

  // Ключевое: число чтений одинаково, где бы ни было различие.
  assert.equal(
    readsLast,
    readsFirst,
    'сравнение должно читать одинаково: ' + readsLast + ' vs ' + readsFirst,
  );
  assert.ok(readsLast >= 64, 'должен быть прочитан каждый символ: ' + readsLast);
});
