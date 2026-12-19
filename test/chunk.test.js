import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  chunkText,
  typingDelayMs,
  htmlEscape,
  toHtml,
  sendChunkWithFallback,
} from '../core/chunk.js';

// ---------------------------------------------------------------- chunkText

test('chunkText: короткий текст — один кусок', () => {
  assert.deepEqual(chunkText('привет мир', 100), ['привет мир']);
});

test('chunkText: 3 абзаца, каждый меньше лимита, вместе больше — 3 куска', () => {
  const p1 = 'a'.repeat(12);
  const p2 = 'b'.repeat(12);
  const p3 = 'c'.repeat(12);
  const text = [p1, p2, p3].join('\n\n');

  const chunks = chunkText(text, 20);
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks, [p1, p2, p3]);
  // Разделители абзацев не теряются.
  assert.equal(chunks.join('\n\n'), text);
});

test('chunkText: два маленьких абзаца склеиваются в один кусок с разделителем', () => {
  const chunks = chunkText(['aaa', 'bbb'].join('\n\n'), 30);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0], 'aaa\n\nbbb');
});

test('chunkText: абзац длиннее лимита режется по строкам', () => {
  const line1 = 'a'.repeat(10);
  const line2 = 'b'.repeat(10);
  const text = line1 + '\n' + line2; // длина 21 > 12

  const chunks = chunkText(text, 12);
  assert.deepEqual(chunks, [line1, line2]);
});

test('chunkText: строка длиннее лимита режется жёстко, все куски <= лимита', () => {
  const maxChars = 10;
  const text = 'x'.repeat(25);
  const chunks = chunkText(text, maxChars);

  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks, ['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
  for (const c of chunks) assert.ok(c.length <= maxChars);
});

test('chunkText: смешанный текст — все куски в лимите и непустые после trim', () => {
  const maxChars = 12;
  const text = [
    'короткий',
    'a'.repeat(30),
    ['линия один', 'линия два'].join('\n'),
    'хвост',
  ].join('\n\n');

  const chunks = chunkText(text, maxChars);
  assert.ok(chunks.length > 0);
  for (const c of chunks) {
    assert.ok(c.length <= maxChars, `кусок слишком длинный: ${c.length}`);
    assert.ok(c.trim().length > 0, 'пустой кусок');
  }
});

test('chunkText: пустая строка и пробелы — []', () => {
  assert.deepEqual(chunkText('', 100), []);
  assert.deepEqual(chunkText('   \n\t \n ', 100), []);
});

test('chunkText: не-строка — []', () => {
  assert.deepEqual(chunkText(123, 100), []);
  assert.deepEqual(chunkText(null, 100), []);
  assert.deepEqual(chunkText(undefined, 100), []);
  assert.deepEqual(chunkText({}, 100), []);
});

// ------------------------------------------------------------- typingDelayMs

const delayOpts = { baseMs: 1000, msPerChar: 30, maxMs: 3000, jitterMs: 100 };

test('typingDelayMs: 0 символов — baseMs + jitter', () => {
  assert.equal(typingDelayMs(0, 0.5, delayOpts), 1050);
});

// Джиттер входит в потолок, иначе пауза вылезает за «1–3 с» из ТЗ.
test('typingDelayMs: много символов — результат равен maxMs, не превышает его', () => {
  assert.equal(typingDelayMs(500, 1, delayOpts), 3000);
});

test('typingDelayMs: инвариант — любой результат в [baseMs, maxMs]', () => {
  const charCounts = [0, 1, 10, 100, 1000, 99999];
  const random01s = [0, 0.5, 1];

  for (const charCount of charCounts) {
    for (const random01 of random01s) {
      const v = typingDelayMs(charCount, random01, delayOpts);
      assert.ok(
        v >= delayOpts.baseMs && v <= delayOpts.maxMs,
        `charCount=${charCount}, random01=${random01}: ${v} вне [${delayOpts.baseMs}, ${delayOpts.maxMs}]`,
      );
    }
  }
});

test('typingDelayMs: random01 = 0 — без довеска', () => {
  assert.equal(typingDelayMs(0, 0, delayOpts), 1000);
});

test('typingDelayMs: результат — целое число', () => {
  const v = typingDelayMs(10, 0.333, delayOpts);
  assert.ok(Number.isInteger(v));
  assert.equal(v, 1000 + 10 * 30 + Math.floor(0.333 * 100));
});

// ---------------------------------------------------------------- htmlEscape

test('htmlEscape: экранирует &, <, >, "', () => {
  assert.equal(
    htmlEscape('a & b < c > d "e"'),
    'a &amp; b &lt; c &gt; d &quot;e&quot;',
  );
});

test('htmlEscape: повторное экранирование & не ломается', () => {
  assert.equal(htmlEscape('&amp;'), '&amp;amp;');
});

// -------------------------------------------------------------------- toHtml

test('toHtml: **жирный** превращается в <b>', () => {
  assert.equal(toHtml('**жирный** текст'), '<b>жирный</b> текст');
});

test('toHtml: HTML из текста экранируется', () => {
  assert.equal(toHtml('<b>'), '&lt;b&gt;');
});

test('toHtml: пустые ** не трогаются', () => {
  assert.equal(toHtml('**'), '**');
});

// -------------------------------------------------- sendChunkWithFallback

// Фейковый api: считает вызовы и отдаёт заранее заданные ответы.
function fakeApi(responses) {
  const calls = [];
  return {
    calls,
    async sendMessage(chatId, text, extra) {
      calls.push({ chatId, text, extra });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

test('sendChunkWithFallback: успех с parseMode — один вызов, тело с <b>', async () => {
  const api = fakeApi([{ ok: true }]);
  const res = await sendChunkWithFallback(api, 42, '**жирный** текст', 'HTML');

  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].chatId, 42);
  assert.equal(api.calls[0].text, '<b>жирный</b> текст');
  assert.deepEqual(api.calls[0].extra, { parseMode: 'HTML' });
  assert.deepEqual(res, { ok: true, usedParseMode: 'HTML', error: null });
});

test('sendChunkWithFallback: ошибка разметки — fallback на plain', async () => {
  const api = fakeApi([
    { ok: false, error: { status: 400, description: "Bad Request: can't parse entities" } },
    { ok: true },
  ]);
  const res = await sendChunkWithFallback(api, 42, '**жирный** текст', 'HTML');

  assert.equal(api.calls.length, 2);
  // Второй вызов — исходный текст и пустые опции.
  assert.equal(api.calls[1].text, '**жирный** текст');
  assert.deepEqual(api.calls[1].extra, {});
  assert.deepEqual(res, { ok: true, usedParseMode: null, error: null });
});

test('sendChunkWithFallback: ошибка не разметки — без повтора, ok: false', async () => {
  const api = fakeApi([
    { ok: false, error: { status: 403, description: 'Forbidden: bot was blocked by the user' } },
  ]);
  const res = await sendChunkWithFallback(api, 42, 'текст', 'HTML');

  assert.equal(api.calls.length, 1);
  assert.equal(res.ok, false);
  assert.equal(res.usedParseMode, 'HTML');
  assert.equal(typeof res.error, 'string');
  assert.match(res.error, /blocked/);
});

test('sendChunkWithFallback: parseMode не задан — один вызов с {}', async () => {
  const api = fakeApi([{ ok: true }]);
  const res = await sendChunkWithFallback(api, 42, 'просто текст', null);

  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].text, 'просто текст');
  assert.deepEqual(api.calls[0].extra, {});
  assert.deepEqual(res, { ok: true, usedParseMode: null, error: null });
});

test('sendChunkWithFallback: api бросает сетевую ошибку — исключение не вылетает, повтора нет', async () => {
  const api = fakeApi([new Error('network down')]);
  const res = await sendChunkWithFallback(api, 42, 'текст', 'HTML');

  assert.equal(api.calls.length, 1);
  assert.equal(res.ok, false);
  // Разметка была применена, поэтому честно сообщаем режим, а не null.
  assert.equal(res.usedParseMode, 'HTML');
  assert.equal(res.error, 'network down');
});

test('sendChunkWithFallback: ошибка в error.message тоже даёт fallback', async () => {
  // Часть адаптеров кладёт текст ошибки в message, а не в description.
  const api = fakeApi([
    { ok: false, error: { message: "Bad Request: can't parse entities" } },
    { ok: true },
  ]);
  const res = await sendChunkWithFallback(api, 42, '**жирный** текст', 'HTML');

  assert.equal(api.calls.length, 2, 'должен быть повтор plain');
  assert.deepEqual(res, { ok: true, usedParseMode: null, error: null });
});

// Адаптер может сообщать об ошибке разметки и исключением, не только
// структурированным ответом; юзер не должен остаться без сообщения.
test('sendChunkWithFallback: api бросает ошибку разметки — fallback в plain text', async () => {
  const api = fakeApi([new Error("Bad Request: can't parse entities"), { ok: true }]);
  const res = await sendChunkWithFallback(api, 42, '**жирный** текст', 'HTML');

  assert.equal(api.calls.length, 2);
  // Второй вызов — исходный текст и пустые опции.
  assert.equal(api.calls[1].text, '**жирный** текст');
  assert.deepEqual(api.calls[1].extra, {});
  assert.deepEqual(res, { ok: true, usedParseMode: null, error: null });
});

// --- усиление: суррогатная пара на границе разреза
test('chunkText: эмодзи на границе не разрывается на половинки', () => {
  const text = 'abc😀z';
  const chunks = chunkText(text, 4);

  // Каждый кусок обязан быть корректной UTF-16 строкой.
  for (const chunk of chunks) {
    assert.equal(chunk.isWellFormed(), true, 'кусок содержит разорванную пару: ' + JSON.stringify(chunk));
  }
  // Исходный текст восстанавливается полностью.
  assert.equal(chunks.join(''), text);
  // Эмодзи целиком в одном куске.
  assert.ok(chunks.some((c) => c.includes('😀')), 'эмодзи должен остаться целым');
});
