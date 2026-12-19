import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning, providers } from '../config/config.js';
import {
  callLlm,
  createLimiter,
  backoffDelayMs,
  breakerAllows,
  breakerRecord,
  messagesForProfile,
} from '../core/llm.js';
import { jsonResponse, textResponse, llmReply, queueFetch } from '../tools/fake-adapter.js';

const profile = providers.profiles.main;

function fakeKv() {
  const store = new Map();
  return {
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function fakeNow() {
  let clock = 1000;
  return {
    now: () => clock,
    advance(ms) {
      clock += ms;
    },
  };
}

function call(fetchImpl, kv, now, messages) {
  return callLlm({
    fetch: fetchImpl,
    kv,
    now,
    getSecret: () => 'test-key',
    profile,
    messages: messages === undefined ? [{ role: 'user', content: 'привет' }] : messages,
    limiter: createLimiter(tuning.llm.maxConcurrent),
  });
}

test('успешный ответ: запрос и разбор', async () => {
  const { fetchImpl, calls } = queueFetch([llmReply('привет|||как дела')]);
  const result = await call(fetchImpl, fakeKv(), () => 1000);

  assert.equal(result.ok, true);
  assert.equal(result.content, 'привет|||как дела');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, profile.base_url + '/chat/completions');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key');
  assert.equal(calls[0].body.model, profile.model);
  assert.equal(calls[0].body.temperature, profile.temperature);
  assert.equal(calls[0].body.max_tokens, profile.max_tokens);
  assert.equal(calls[0].body.stream, false);
  assert.ok(calls[0].init.signal, 'таймаут задан через AbortSignal');
});

test('429 и 503 — повторяемые, 401 — нет', async () => {
  const retryable = [429, 503, 500];
  for (const status of retryable) {
    const { fetchImpl } = queueFetch([jsonResponse(status, { error: 'x' })]);
    const result = await call(fetchImpl, fakeKv(), () => 1000);
    assert.equal(result.ok, false);
    assert.equal(result.retryable, true, 'статус ' + status);
  }

  const { fetchImpl } = queueFetch([jsonResponse(401, { error: 'no key' })]);
  const auth = await call(fetchImpl, fakeKv(), () => 1000);
  assert.equal(auth.ok, false);
  assert.equal(auth.kind, 'auth');
  assert.equal(auth.retryable, false);
});

test('сетевая ошибка — повторяемая, текст без секретов', async () => {
  const { fetchImpl } = queueFetch([new Error('fetch failed')]);
  const result = await call(fetchImpl, fakeKv(), () => 1000);
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'network');
  assert.equal(result.retryable, true);
  assert.ok(!result.message.includes('test-key'));
});

test('нет ключа — без запроса', async () => {
  const { fetchImpl, calls } = queueFetch([]);
  const result = await callLlm({
    fetch: fetchImpl,
    kv: fakeKv(),
    now: () => 1000,
    getSecret: () => undefined,
    profile,
    messages: [],
    limiter: createLimiter(1),
  });
  assert.equal(result.kind, 'no_key');
  assert.equal(calls.length, 0);
});

test('пустой ответ модели — повторяемая ошибка', async () => {
  const { fetchImpl } = queueFetch([jsonResponse(200, { choices: [{ message: { content: '   ' } }] })]);
  const result = await call(fetchImpl, fakeKv(), () => 1000);
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'empty');
  assert.equal(result.retryable, true);
});

test('не-JSON в ответе — повторяемая ошибка', async () => {
  const { fetchImpl } = queueFetch([textResponse(200, 'не json')]);
  const result = await call(fetchImpl, fakeKv(), () => 1000);
  assert.equal(result.kind, 'parse');
  assert.equal(result.retryable, true);
});

test('circuit breaker: открывается после N ошибок подряд и закрывается после кулдауна', async () => {
  const kv = fakeKv();
  const clock = fakeNow();

  for (let i = 0; i < tuning.llm.breakerThreshold; i += 1) {
    const { fetchImpl } = queueFetch([jsonResponse(500, {})]);
    await call(fetchImpl, kv, clock.now);
  }
  assert.equal(await breakerAllows(kv, profile.name, clock.now()), false);

  const blocked = await call(queueFetch([]).fetchImpl, kv, clock.now);
  assert.equal(blocked.kind, 'breaker');
  assert.equal(blocked.retryable, false);

  clock.advance(tuning.llm.breakerCooldownMs);
  assert.equal(await breakerAllows(kv, profile.name, clock.now()), true);
});

test('circuit breaker: успех сбрасывает счётчик', async () => {
  const kv = fakeKv();
  const now = () => 1000;
  await breakerRecord(kv, profile.name, now(), false);
  await breakerRecord(kv, profile.name, now(), false);
  await breakerRecord(kv, profile.name, now(), true);
  await breakerRecord(kv, profile.name, now(), false);
  assert.equal(await breakerAllows(kv, profile.name, now()), true);
});

test('backoff растёт с попыткой и содержит jitter', () => {
  const first = backoffDelayMs(1, 0);
  const second = backoffDelayMs(2, 0);
  assert.equal(first, tuning.llm.backoffBaseMs);
  assert.equal(second, tuning.llm.backoffBaseMs * 2);
  assert.equal(backoffDelayMs(1, 1), tuning.llm.backoffBaseMs + tuning.llm.backoffJitterMs);
});

test('лимит параллельных запросов: не больше maxConcurrent одновременно', async () => {
  const limiter = createLimiter(2);
  let active = 0;
  let peak = 0;
  const task = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    active -= 1;
    return active;
  };
  const results = await Promise.all([limiter(task), limiter(task), limiter(task), limiter(task), limiter(task)]);
  assert.equal(results.length, 5);
  assert.equal(peak, 2);
});

// --- усиление: таймаут должен реально срабатывать, а не просто существовать
test('таймаут реально обрывает зависший запрос', async () => {
  const profile = { ...providers.profiles.main, timeout: 30 };
  // fetch, который висит и завершается только по abort.
  const hangingFetch = (url, init) => new Promise((resolve, reject) => {
    if (init && init.signal) {
      init.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    }
  });

  const startedAt = Date.now();
  // Гонка с жёстким пределом: если таймаут не сработает, тест упадёт быстро,
  // а не повиснет вместе со всем прогоном.
  const result = await Promise.race([
    callLlm({
      fetch: hangingFetch,
      kv: fakeKv(),
      now: () => 1000,
      getSecret: () => 'test-key',
      profile,
      messages: [{ role: 'user', content: 'x' }],
      limiter: createLimiter(1),
    }),
    new Promise((resolve) => {
      setTimeout(() => resolve({ ok: false, kind: 'test_timeout', retryable: false, message: 'не оборвался' }), 1500);
    }),
  ]);
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, false, 'зависший запрос должен завершиться ошибкой');
  assert.notEqual(result.kind, 'test_timeout', 'таймаут не сработал — запрос висит');
  assert.equal(result.retryable, true);
  assert.ok(elapsed < 2000, 'таймаут должен сработать быстро, прошло: ' + elapsed + ' мс');
});


// --- прокси, которые не принимают роль system
test('messagesForProfile: обычный провайдер оставляет system как есть', () => {
  const messages = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'U' },
  ];
  assert.deepEqual(messagesForProfile(messages, { system_role: true }), messages);
  assert.deepEqual(messagesForProfile(messages, {}), messages);
});

test('messagesForProfile: без system роль склеивается с первым вопросом', () => {
  const messages = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'U' },
    { role: 'assistant', content: 'A' },
    { role: 'user', content: 'U2' },
  ];
  const out = messagesForProfile(messages, { system_role: false });

  assert.equal(out.some((m) => m.role === 'system'), false, 'роли system быть не должно');
  assert.deepEqual(out[0], { role: 'user', content: 'S\n\nU' });
  assert.deepEqual(out.slice(1), [
    { role: 'assistant', content: 'A' },
    { role: 'user', content: 'U2' },
  ]);
});

test('messagesForProfile: несколько system-сообщений склеиваются', () => {
  const messages = [
    { role: 'system', content: 'S1' },
    { role: 'system', content: 'S2' },
    { role: 'user', content: 'U' },
  ];
  const out = messagesForProfile(messages, { system_role: false });
  assert.deepEqual(out, [{ role: 'user', content: 'S1\nS2\n\nU' }]);
});

test('messagesForProfile: если пользователя нет — промпт добавляется первым', () => {
  const out = messagesForProfile([{ role: 'system', content: 'S' }], { system_role: false });
  assert.deepEqual(out, [{ role: 'user', content: 'S' }]);
});
