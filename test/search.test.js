import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning, search as searchConfig } from '../config/config.js';
import { serperSearch, formatResults, searchCacheKey } from '../core/search.js';
import { jsonResponse, queueFetch } from '../tools/fake-adapter.js';

const S = tuning.search;

function fakeKv() {
  const store = new Map();
  const options = new Map();
  return {
    store,
    options,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value, opts) {
      store.set(key, value);
      options.set(key, opts);
    },
    async delete(key) {
      store.delete(key);
      options.delete(key);
    },
  };
}

const ORGANIC = [
  { title: 'Первый', link: 'https://one', snippet: 'сниппет один' },
  { title: 'Второй', link: 'https://two', snippet: 'сниппет два' },
  { title: 'Третий', link: 'https://three', snippet: 'сниппет три' },
  { title: 'Четвёртый', link: 'https://four', snippet: 'сниппет четыре' },
  { title: 'Пятый', link: 'https://five', snippet: 'сниппет пять' },
];

function search(fetchImpl, kv, query) {
  return serperSearch({ fetch: fetchImpl, kv, getSecret: () => 'serper-key', query });
}

test('выдача: топ-3 в формате "1. title — snippet (link)"', () => {
  const text = formatResults(ORGANIC);
  const lines = text.split('\n');
  assert.equal(lines.length, S.topN);
  assert.equal(lines[0], '1. Первый — сниппет один (https://one)');
  assert.equal(lines[2], '3. Третий — сниппет три (https://three)');
  assert.ok(!text.includes('Четвёртый'));
});

test('выдача: длинный snippet обрезается', () => {
  const long = 'x'.repeat(S.snippetMaxChars + 50);
  const text = formatResults([{ title: 'T', link: 'https://t', snippet: long }]);
  assert.ok(text.includes('…'));
  assert.ok(text.length < long.length);
});

test('выдача: общий объём ограничен', () => {
  const items = [];
  for (let i = 0; i < S.topN; i += 1) {
    items.push({ title: 'T' + i, link: 'https://x' + i, snippet: 'y'.repeat(S.snippetMaxChars) });
  }
  const text = formatResults(items);
  assert.ok(text.length <= S.totalMaxChars + S.snippetMaxChars + S.topN * S.snippetMaxChars);
  assert.ok(text.length <= S.totalMaxChars + 1);
});

test('выдача: лимит соблюдается ВКЛЮЧАЯ переводы строк', () => {
  // Три строки, которые по отдельности влезают, а с разделителями — нет.
  const items = [];
  for (let i = 0; i < S.topN; i += 1) {
    items.push({ title: 't'.repeat(791), link: '', snippet: '' });
  }
  const text = formatResults(items);
  assert.ok(text.length <= S.totalMaxChars, 'длина ' + text.length + ' > ' + S.totalMaxChars);
});

test('выдача: null и мусор в organic не роняют поиск', () => {
  const text = formatResults([null, { title: 'ok', link: 'l', snippet: 's' }, 'строка', 42]);
  assert.ok(text.includes('ok'), 'корректный элемент должен попасть в выдачу');
  assert.ok(!text.includes('null'));
});

test('выдача: пустой organic не роняет', () => {
  assert.equal(formatResults([]), '');
  assert.equal(formatResults([{ title: 'только заголовок' }]), '1. только заголовок —  ()');
});

test('ключ кэша: короткий хеш, допустимые символы и длина', () => {
  const key = searchCacheKey('курс доллара сегодня?');
  assert.match(key, /^search:[0-9a-f]+$/);
  assert.ok(key.length <= tuning.tgcloud.kvKeyMaxLen, 'длина ' + key.length);
  // Кириллица в hex дала бы сотни символов — теперь длина не зависит от запроса.
  assert.equal(searchCacheKey('я'.repeat(200)).length, key.length);
});

test('ключ кэша не зависит от регистра и лишних пробелов', () => {
  assert.equal(searchCacheKey('Курс Доллара'), searchCacheKey('  курс доллара  '));
  assert.notEqual(searchCacheKey('курс доллара'), searchCacheKey('курс евро'));
});

test('сбой kv при чтении кэша не ломает поиск', async () => {
  const { fetchImpl, calls } = queueFetch([jsonResponse(200, { organic: ORGANIC })]);
  const brokenKv = {
    async get() {
      throw new Error('kv недоступен');
    },
    async set() {
      throw new Error('kv недоступен');
    },
    async delete() {},
  };
  const result = await serperSearch({ fetch: fetchImpl, kv: brokenKv, getSecret: () => 'k', query: 'q' });
  assert.equal(result.ok, true);
  assert.equal(result.cached, false);
  assert.equal(calls.length, 1);
});

test('сбой kv при записи кэша не ломает поиск', async () => {
  const { fetchImpl } = queueFetch([jsonResponse(200, { organic: ORGANIC })]);
  const brokenKv = {
    async get() {
      return null;
    },
    async set() {
      throw new Error('kv: значение слишком большое');
    },
    async delete() {},
  };
  const result = await serperSearch({ fetch: fetchImpl, kv: brokenKv, getSecret: () => 'k', query: 'q' });
  assert.equal(result.ok, true);
  assert.ok(result.text.includes('1. Первый'));
});

test('запрос к Serper: метод, заголовки и тело по ТЗ', async () => {
  const { fetchImpl, calls } = queueFetch([jsonResponse(200, { organic: ORGANIC })]);
  const result = await search(fetchImpl, fakeKv(), 'курс доллара');

  assert.equal(result.ok, true);
  assert.equal(result.cached, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, searchConfig.url);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['X-API-KEY'], 'serper-key');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0].body, {
    q: 'курс доллара',
    num: S.num,
    gl: searchConfig.gl,
    hl: searchConfig.hl,
  });
  assert.ok(calls[0].init.signal, 'таймаут задан через AbortSignal');
  assert.ok(result.text.includes('1. Первый'));
});

test('кэш: одинаковый запрос не дёргает Serper второй раз', async () => {
  const kv = fakeKv();
  const { fetchImpl, calls } = queueFetch([jsonResponse(200, { organic: ORGANIC })]);

  const first = await search(fetchImpl, kv, 'курс доллара');
  const second = await search(fetchImpl, kv, 'курс доллара');

  assert.equal(calls.length, 1);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(second.text, first.text);
  const entry = kv.options.get(searchCacheKey('курс доллара'));
  assert.equal(entry.ttlMs, S.cacheTtlMs);
});

test('4xx не ретраим (кредиты), 5xx и сеть — ретраим', async () => {
  const bad = await search(queueFetch([jsonResponse(400, {})]).fetchImpl, fakeKv(), 'q');
  assert.equal(bad.ok, false);
  assert.equal(bad.kind, 'http');
  assert.equal(bad.retryable, false);

  const server = await search(queueFetch([jsonResponse(503, {})]).fetchImpl, fakeKv(), 'q');
  assert.equal(server.retryable, true);

  const network = await search(queueFetch([new Error('fetch failed')]).fetchImpl, fakeKv(), 'q');
  assert.equal(network.kind, 'network');
  assert.equal(network.retryable, true);
});

test('нет ключа — без запроса и без падения', async () => {
  const { fetchImpl, calls } = queueFetch([]);
  const result = await serperSearch({ fetch: fetchImpl, kv: fakeKv(), getSecret: () => undefined, query: 'q' });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'no_key');
  assert.equal(calls.length, 0);
});

test('ответ без organic — пустая выдача, но успех', async () => {
  const { fetchImpl } = queueFetch([jsonResponse(200, {})]);
  const result = await search(fetchImpl, fakeKv(), 'q');
  assert.equal(result.ok, true);
  assert.equal(result.text, '');
  assert.deepEqual(result.results, []);
});
