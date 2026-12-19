import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  splitReplies,
  extractSearchTag,
  stripSearchTags,
  hasSearchTag,
  parseCommand,
} from '../core/parse.js';

test('splitReplies: режет на три части', () => {
  assert.deepEqual(splitReplies('а|||б|||в', '|||'), ['а', 'б', 'в']);
});

test('splitReplies: выбрасывает пустые куски', () => {
  assert.deepEqual(splitReplies('а|||  |||б', '|||'), ['а', 'б']);
});

test('splitReplies: пустая строка даёт пустой массив', () => {
  assert.deepEqual(splitReplies('', '|||'), []);
});

test('splitReplies: не-строка даёт пустой массив', () => {
  assert.deepEqual(splitReplies(null, '|||'), []);
  assert.deepEqual(splitReplies(undefined, '|||'), []);
  assert.deepEqual(splitReplies(42, '|||'), []);
});

test('splitReplies: куски тримнуты', () => {
  assert.deepEqual(splitReplies('  а  |||  б  ', '|||'), ['а', 'б']);
});

test('extractSearchTag: только тег', () => {
  const r = extractSearchTag('<search>погода</search>', { maxQueryChars: 100 });
  assert.equal(r.query, 'погода');
  assert.equal(r.rest, '');
  assert.equal(r.only, true);
});

test('extractSearchTag: тег и текст вокруг', () => {
  const r = extractSearchTag('вот <search>курс доллара</search> ответ', {
    maxQueryChars: 100,
  });
  assert.equal(r.query, 'курс доллара');
  assert.equal(r.rest, 'вот  ответ');
  assert.equal(r.only, false);
});

test('extractSearchTag: пробелы внутри скобок и верхний регистр', () => {
  const r = extractSearchTag('<SEARCH >  что нового  </ SEARCH >', {
    maxQueryChars: 100,
  });
  assert.equal(r.query, 'что нового');
  assert.equal(r.rest, '');
  assert.equal(r.only, true);
});

test('extractSearchTag: два тега — берём первый, rest без обоих', () => {
  const r = extractSearchTag(
    '<search>первый</search> середина <search>второй</search>',
    { maxQueryChars: 100 },
  );
  assert.equal(r.query, 'первый');
  assert.equal(r.rest, 'середина');
  assert.equal(r.only, false);
});

test('extractSearchTag: тега нет', () => {
  const r = extractSearchTag('  обычный текст  ', { maxQueryChars: 100 });
  assert.equal(r.query, null);
  assert.equal(r.rest, 'обычный текст');
  assert.equal(r.only, false);
});

test('extractSearchTag: обрезка query до maxQueryChars', () => {
  const r = extractSearchTag('<search>abcdefghij</search>', { maxQueryChars: 4 });
  assert.equal(r.query, 'abcd');
});

test('stripSearchTags: несколько тегов, текст вокруг сохранён, трим', () => {
  const out = stripSearchTags(
    '  до <search>один</search> середина <search >два</ search> после  ',
  );
  assert.equal(out, 'до  середина  после');
});

test('stripSearchTags: нет тегов — просто трим', () => {
  assert.equal(stripSearchTags('  привет  '), 'привет');
});

test('hasSearchTag: true когда тег есть', () => {
  assert.equal(hasSearchTag('текст <search>q</search>'), true);
});

test('hasSearchTag: false когда тега нет', () => {
  assert.equal(hasSearchTag('просто текст'), false);
  assert.equal(hasSearchTag('<searchless>x</searchless>'), false);
});

test('extractSearchTag: вложенный тег не утекает юзеру', () => {
  const r = extractSearchTag('<search>outer<search>inner</search>tail</search>', {
    maxQueryChars: 200,
  });
  assert.ok(!/search/i.test(r.rest), 'в rest остался служебный тег: ' + JSON.stringify(r.rest));
});

test('extractSearchTag: вложенные теги не утекают и в поисковый запрос', () => {
  const r = extractSearchTag('<search>outer<search>inner</search>tail</search>', {
    maxQueryChars: 200,
  });
  assert.ok(!/search/i.test(r.query), 'тег попал в query: ' + JSON.stringify(r.query));
  assert.ok(!/search/i.test(r.rest), 'тег попал в rest: ' + JSON.stringify(r.rest));
  assert.equal(r.rest, '');
  assert.equal(r.only, true);
});

test('extractSearchTag: незакрытый тег трактуется как запрос и не уходит юзеру', () => {
  const r = extractSearchTag('hello <search>private query', { maxQueryChars: 200 });
  assert.equal(r.query, 'private query');
  assert.equal(r.rest, 'hello');
  assert.ok(!/search/i.test(r.rest));

  const onlyOpen = extractSearchTag('<search>незакрытый', { maxQueryChars: 200 });
  assert.equal(onlyOpen.query, 'незакрытый');
  assert.equal(onlyOpen.rest, '');
  assert.equal(onlyOpen.only, true);
});

test('extractSearchTag: одиночный закрывающий тег вычищается', () => {
  const r = extractSearchTag('hello </SEARCH>', { maxQueryChars: 200 });
  assert.equal(r.query, null);
  assert.equal(r.rest, 'hello');
});

test('extractSearchTag: обычный текст без тегов не меняется', () => {
  const r = extractSearchTag('просто текст', { maxQueryChars: 200 });
  assert.equal(r.query, null);
  assert.equal(r.rest, 'просто текст');
});

test('parseCommand: простая команда', () => {
  const r = parseCommand('/status', { maxArgs: 10 });
  assert.equal(r.isCommand, true);
  assert.equal(r.name, 'status');
  assert.deepEqual(r.args, []);
  assert.equal(r.raw, '/status');
});

test('parseCommand: упоминание бота отбрасывается', () => {
  const r = parseCommand('/Status@MyBot', { maxArgs: 10 });
  assert.equal(r.isCommand, true);
  assert.equal(r.name, 'status');
  assert.deepEqual(r.args, []);
});

test('parseCommand: аргументы сохраняют регистр', () => {
  const r = parseCommand('/bind КОД', { maxArgs: 10 });
  assert.equal(r.name, 'bind');
  assert.deepEqual(r.args, ['КОД']);
});

test('parseCommand: maxArgs отбрасывает лишние', () => {
  const r = parseCommand('/persona set anya system привет мир', { maxArgs: 2 });
  assert.equal(r.name, 'persona');
  assert.deepEqual(r.args, ['set', 'anya']);
});

test('parseCommand: обычный текст — не команда', () => {
  const r = parseCommand('просто текст', { maxArgs: 10 });
  assert.equal(r.isCommand, false);
  assert.equal(r.name, '');
  assert.deepEqual(r.args, []);
  assert.equal(r.raw, 'просто текст');
});

test('parseCommand: ведущие пробелы и имя в нижнем регистре', () => {
  const r = parseCommand(' /mute 10 ', { maxArgs: 10 });
  assert.equal(r.isCommand, true);
  assert.equal(r.name, 'mute');
  assert.deepEqual(r.args, ['10']);
  assert.equal(r.raw, '/mute 10');
});

// --- усиление по мутационному аудиту: мутация «убрать флаг i» должна падать
test('extractSearchTag: верхний регистр с текстом вокруг (ловит потерю флага i)', () => {
  const input = 'before <SEARCH>private query</SEARCH> after';
  const r = extractSearchTag(input, { maxQueryChars: 200 });

  assert.equal(r.query, 'private query');
  assert.equal(r.rest, 'before  after');
  assert.equal(r.only, false);

  // Без флага i регулярка не найдёт тег, и запрос «утечёт» в rest.
  assert.ok(!r.rest.includes('private query'), 'запрос не должен попадать в текст для юзера');
  assert.equal(stripSearchTags(input), 'before  after');
  assert.equal(hasSearchTag(input), true);
});

test('extractSearchTag: смешанный регистр тега', () => {
  const r = extractSearchTag('до <SeArCh>q</sEaRcH> после', { maxQueryChars: 200 });
  assert.equal(r.query, 'q');
  assert.equal(r.rest, 'до  после');
});
