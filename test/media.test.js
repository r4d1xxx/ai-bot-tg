import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning, providers } from '../config/config.js';
import { buildMultipart, transcribeAudio } from '../core/media.js';
import { jsonResponse, queueFetch } from '../tools/fake-adapter.js';

const profile = providers.profiles.main;
const BOUNDARY = '----tgbot-test';

function decode(bytes) {
  return new TextDecoder().decode(bytes);
}

test('multipart: поля, файл и границы', () => {
  const body = buildMultipart(
    { model: 'whisper-1' },
    [{ name: 'file', filename: 'voice.ogg', mime: 'audio/ogg', bytes: new Uint8Array([1, 2, 3]) }],
    BOUNDARY,
  );
  const text = decode(body);
  assert.ok(text.includes('--' + BOUNDARY));
  assert.ok(text.includes('Content-Disposition: form-data; name="model"'));
  assert.ok(text.includes('whisper-1'));
  assert.ok(text.includes('filename="voice.ogg"'));
  assert.ok(text.includes('Content-Type: audio/ogg'));
  assert.ok(text.endsWith('--' + BOUNDARY + '--\r\n'));
  // Байты файла попали внутрь тела (1, 2, 3 подряд).
  let found = false;
  for (let i = 0; i + 2 < body.length; i += 1) {
    if (body[i] === 1 && body[i + 1] === 2 && body[i + 2] === 3) {
      found = true;
      break;
    }
  }
  assert.equal(found, true);
});

test('расшифровка: успех', async () => {
  const { fetchImpl, calls } = queueFetch([jsonResponse(200, { text: '  привет из голоса  ' })]);
  const result = await transcribeAudio({
    fetch: fetchImpl,
    getSecret: () => 'test-key',
    profile,
    bytes: new Uint8Array([1, 2, 3]),
    mime: 'audio/ogg',
    boundary: BOUNDARY,
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'привет из голоса');
  assert.equal(calls[0].url, profile.base_url + '/audio/transcriptions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key');
  assert.ok(calls[0].init.headers['Content-Type'].includes(BOUNDARY));
  assert.ok(calls[0].init.signal, 'таймаут задан через AbortSignal');
});

test('расшифровка: профиль без аудио — вежливый отказ без запроса', async () => {
  const { fetchImpl, calls } = queueFetch([]);
  const result = await transcribeAudio({
    fetch: fetchImpl,
    getSecret: () => 'test-key',
    profile: providers.profiles.fast,
    bytes: new Uint8Array([1]),
    boundary: BOUNDARY,
  });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'disabled');
  assert.equal(calls.length, 0);
});

test('расшифровка: нет ключа и ошибка HTTP', async () => {
  const noKey = await transcribeAudio({
    fetch: queueFetch([]).fetchImpl,
    getSecret: () => undefined,
    profile,
    bytes: new Uint8Array([1]),
    boundary: BOUNDARY,
  });
  assert.equal(noKey.kind, 'no_key');

  const http = await transcribeAudio({
    fetch: queueFetch([jsonResponse(415, {})]).fetchImpl,
    getSecret: () => 'test-key',
    profile,
    bytes: new Uint8Array([1]),
    boundary: BOUNDARY,
  });
  assert.equal(http.ok, false);
  assert.equal(http.kind, 'http');
});

test('расшифровка: пустой текст — ошибка', async () => {
  const result = await transcribeAudio({
    fetch: queueFetch([jsonResponse(200, { text: '   ' })]).fetchImpl,
    getSecret: () => 'test-key',
    profile,
    bytes: new Uint8Array([1]),
    boundary: BOUNDARY,
  });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'empty');
});

test('расшифровка: длинный текст обрезается по лимиту', async () => {
  const long = 'я'.repeat(tuning.media.transcriptMaxChars + 100);
  const result = await transcribeAudio({
    fetch: queueFetch([jsonResponse(200, { text: long })]).fetchImpl,
    getSecret: () => 'test-key',
    profile,
    bytes: new Uint8Array([1]),
    boundary: BOUNDARY,
  });
  assert.equal(result.text.length, tuning.media.transcriptMaxChars);
});
