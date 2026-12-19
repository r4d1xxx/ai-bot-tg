import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning } from '../config/config.js';
import { redact, redactError, redactObject } from '../core/redact.js';

const TG_TOKEN = '1234567890:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

test('токен Telegram скрывается целиком', () => {
  assert.equal(redact(TG_TOKEN), '[REDACTED]');
});

test('токен Telegram в ссылке на файл не виден', () => {
  const url =
    'https://api.telegram.org/file/bot1234567890:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/voice/file_1.oga';
  const out = redact(url);
  assert.ok(!out.includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'));
  assert.ok(out.includes('file_1.oga'));
});

test('Bearer-токен скрывается, схема сохранена', () => {
  assert.equal(redact('Authorization: Bearer abc.def.ghi'), 'Authorization: Bearer [REDACTED]');
});

test('заголовок X-API-KEY сохраняется, значение скрыто', () => {
  const out = redact('X-API-KEY: 0123456789abcdef0123');
  assert.ok(out.startsWith('X-API-KEY'));
  assert.ok(out.includes('[REDACTED]'));
  assert.ok(!out.includes('0123456789abcdef0123'));
});

test('пара api_key= в query скрыта, остальное цело', () => {
  const out = redact('https://x.dev/search?q=cat&api_key=SECRETVALUE123');
  assert.ok(out.includes('api_key=[REDACTED]'));
  assert.ok(out.includes('q=cat'));
  assert.ok(!out.includes('SECRETVALUE123'));
});

test('ключ с префиксом sk- скрывается целиком', () => {
  assert.equal(redact('sk-abcdefghijklmnopqrstuvwxyz012345'), '[REDACTED]');
});

test('длинное слово из букв и цифр скрывается', () => {
  const word = 'a'.repeat(tuning.logs.keyMinLen - 1) + '1';
  assert.equal(redact(word), '[REDACTED]');
});

test('длинное слово только из букв не трогается', () => {
  const word = 'z'.repeat(tuning.logs.keyMinLen + 10);
  assert.equal(redact(word), word);
});

test('длинная hex-строка скрывается', () => {
  const hex = 'deadbeef'.repeat(tuning.logs.keyMinLen / 8 + 1);
  assert.ok(hex.length >= tuning.logs.keyMinLen);
  assert.equal(redact(hex), '[REDACTED]');
});

test('обычный русский текст не изменяется', () => {
  const text = 'привет, как дела? я тут';
  assert.equal(redact(text), text);
});

test('короткие числа не трогаются', () => {
  assert.equal(redact('42'), '42');
});

test('URL без ключей не изменяется', () => {
  const url = 'https://example.com/path/to/page';
  assert.equal(redact(url), url);
});

test('длинная строка обрезается по maxLen с многоточием', () => {
  const long = 'z'.repeat(tuning.logs.maxLen + 500);
  const out = redact(long);
  assert.ok(out.length <= tuning.logs.maxLen);
  assert.ok(out.endsWith('…'));
});

test('redactError: имя и message без стектрейса', () => {
  const err = new Error('boom');
  err.stack = 'Error: boom\n    at foo (/tmp/x.js:1:1)';
  const out = redactError(err);
  assert.ok(out.includes('Error: boom'));
  assert.ok(!out.includes('at '));
});

test('redactError: токен Telegram в message скрыт', () => {
  const err = new Error('bad token ' + TG_TOKEN);
  const out = redactError(err);
  assert.ok(!out.includes(TG_TOKEN));
  assert.ok(out.includes('[REDACTED]'));
});

test('redactObject: строки скрыты, обычный текст цел', () => {
  const out = redactObject({
    a: 'sk-abcdefghijklmnopqrstuvwxyz012345',
    b: { c: 'обычный текст' },
  });
  assert.ok(out.includes('[REDACTED]'));
  assert.ok(out.includes('обычный текст'));
});

test('redactObject: циклический объект не роняет', () => {
  const obj = { a: 'x' };
  obj.self = obj;
  assert.doesNotThrow(() => redactObject(obj));
});
