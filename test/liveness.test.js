// Новые «живые» механики: реакции, факты, опечатка, ссылки, чтение файлов.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tuning, texts } from '../config/config.js';
import { extractReactTag, extractFactTags, makeTypo, removeAllReactTags } from '../core/parse.js';
import { findLinks, extractTitle } from '../core/link.js';
import { isTextMime } from '../core/media.js';
import { createTestBot, llmReply, messageUpdate, routerFetchFactory } from '../tools/fake-adapter.js';

// ------------------------------------------------------------ реакции

test('реакция: тег вырезается, эмодзи достаётся', () => {
  const r = extractReactTag('хаха <react>🔥</react>', tuning.react.maxLength);
  assert.equal(r.emoji, '🔥');
  assert.equal(r.rest, 'хаха');
  assert.equal(r.only, false);
});

test('реакция: только тег — only, значит можно молчать', () => {
  const r = extractReactTag('<react>👍</react>', tuning.react.maxLength);
  assert.equal(r.emoji, '👍');
  assert.equal(r.only, true);
  assert.equal(r.rest, '');
});

test('реакция: незакрытый тег до юзера не доходит', () => {
  assert.equal(removeAllReactTags('ок <react>🔥'), 'ок');
  const r = extractReactTag('ок <react>🔥', tuning.react.maxLength);
  assert.equal(r.emoji, null);
  assert.equal(r.rest, 'ок');
});

// -------------------------------------------------------------- факты

test('факты: несколько тегов, остаток текста чистый', () => {
  const r = extractFactTags('понял <fact>любит кофе</fact> и <fact>живёт в москве</fact>');
  assert.deepEqual(r.facts, ['любит кофе', 'живёт в москве']);
  assert.equal(r.rest, 'понял и');
});

test('факты: пустой тег игнорируется', () => {
  const r = extractFactTags('а<fact>   </fact>б');
  assert.deepEqual(r.facts, []);
  assert.equal(r.rest, 'аб');
});

// ------------------------------------------------------------ опечатка

test('опечатка: переставляет пару букв, длина не меняется', () => {
  const text = 'привет как дела у тебя сегодня';
  const typo = makeTypo(text, 0, { swapWindow: tuning.typo.swapWindow });
  assert.notEqual(typo, null);
  assert.equal(typo.length, text.length);
  // Тот же набор букв, только порядок другой.
  assert.deepEqual([...typo].sort(), [...text].sort());
});

test('опечатка: текст без пар букв не ломается', () => {
  assert.equal(makeTypo('12345', 0, { swapWindow: 10 }), null);
});

// --------------------------------------------------------------- ссылки

test('ссылки: находим URL и отбрасываем хвостовую пунктуацию', () => {
  const links = findLinks('смотри https://example.com/page. и ещё https://x.dev/a?b=1)', 3);
  assert.deepEqual(links, ['https://example.com/page', 'https://x.dev/a?b=1']);
});

test('ссылки: лимит и отсутствие дублей', () => {
  const links = findLinks('https://a.ru https://a.ru https://b.ru https://c.ru', 2);
  assert.deepEqual(links, ['https://a.ru', 'https://b.ru']);
});

test('ссылки: <title> достаётся и чистится', () => {
  const html = '<html><head><title>  Новости &amp;  погода </title></head></html>';
  assert.equal(extractTitle(html, 100), 'Новости & погода');
});

test('ссылки: без title берём og:title', () => {
  const html = '<meta property="og:title" content="Заголовок OG">';
  assert.equal(extractTitle(html, 100), 'Заголовок OG');
});

// ------------------------------------------------------- текстовые файлы

test('файлы: текст читается, бинарь нет', () => {
  assert.equal(isTextMime('text/plain'), true);
  assert.equal(isTextMime('application/json'), true);
  assert.equal(isTextMime('text/markdown; charset=utf-8'), true);
  assert.equal(isTextMime('video/mp4'), false);
  assert.equal(isTextMime('application/pdf'), false);
  assert.equal(isTextMime(null), false);
});

// ------------------------------------------------ интеграция в конвейере

test('конвейер: реакция без текста ставится на входящее сообщение', async () => {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('<react>🔥</react>')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  const boot = await bot.boot();
  await bot.handleUpdate(messageUpdate('100', '777', '/bind ' + boot.code));

  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 55,
      from: { id: 777 },
      chat: { id: 100, type: 'private' },
      date: 0,
      text: 'мем смешной',
    },
  });
  await fake.adapter.tasks.drain(bot.runTask, 50);

  assert.equal(fake.reactions.length, 1);
  assert.deepEqual(fake.reactions[0], { chatId: '100', messageId: 55, emoji: '🔥' });
  // И текстового ответа нет: бот молчит, это и есть задумка.
  const sentAfterBind = fake.sent.filter((item) => item.text !== texts.bindOk);
  assert.equal(sentAfterBind.length, 0);
});

test('конвейер: текстовый документ уходит модели содержимым', async () => {
  const { fetchImpl, calls } = routerFetchFactory([
    ['chat/completions', () => llmReply('вижу лог')],
  ]);
  const content = 'ERROR: что-то упало\n';
  const base64 = Buffer.from(content, 'utf8').toString('base64');
  const { bot, fake } = createTestBot({
    fetch: fetchImpl,
    files: { d1: { bytes: new Uint8Array([1]), base64, mime: 'text/plain' } },
  });
  const boot = await bot.boot();
  await bot.handleUpdate(messageUpdate('100', '777', '/bind ' + boot.code));

  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: 777 },
      chat: { id: 100, type: 'private' },
      date: 0,
      document: { file_id: 'd1', file_name: 'error.log', mime_type: 'text/plain' },
    },
  });
  await fake.adapter.tasks.drain(bot.runTask, 50);

  const llmCall = calls.find((call) => call.url.includes('chat/completions'));
  const last = llmCall.body.messages[llmCall.body.messages.length - 1];
  assert.ok(String(last.content).includes('ERROR: что-то упало'), String(last.content));
  assert.ok(String(last.content).includes('error.log'), String(last.content));
});
