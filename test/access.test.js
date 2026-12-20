// Права гостя: допущенный человек общается, но не меняет настройки бота.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { texts } from '../config/config.js';
import { createTestBot, llmReply, messageUpdate, routerFetchFactory } from '../tools/fake-adapter.js';

const OWNER = '777';
const GUEST = '555';
const OWNER_CHAT = '100';

async function boundBot() {
  const { fetchImpl } = routerFetchFactory([['chat/completions', () => llmReply('ок')]]);
  const { bot, fake } = createTestBot({ fetch: fetchImpl });
  const boot = await bot.boot();
  await bot.handleUpdate(messageUpdate(OWNER_CHAT, OWNER, '/bind ' + boot.code));
  await bot.handleUpdate(messageUpdate(OWNER_CHAT, OWNER, '/access add ' + GUEST));
  return { bot, fake };
}

function lastSent(fake) {
  return fake.sent[fake.sent.length - 1];
}

test('гость: /persona set не меняет глобальную персону', async () => {
  const { bot, fake } = await boundBot();

  await bot.handleUpdate(messageUpdate(GUEST, GUEST, '/persona set anya system взлом'));
  assert.equal(lastSent(fake).text, texts.onlyOwner);

  // Персона осталась прежней: сама anya не тронута.
  const anya = await bot.loadPersona('anya');
  assert.notEqual(anya.system, 'взлом');
});

test('гость: /access add и /send не работают', async () => {
  const { bot, fake } = await boundBot();

  await bot.handleUpdate(messageUpdate(GUEST, GUEST, '/access add 901'));
  assert.equal(lastSent(fake).text, texts.onlyOwner);
  assert.equal(await bot.getState('access:901'), null);

  await bot.handleUpdate(messageUpdate(GUEST, GUEST, '/send ' + OWNER + ' спам'));
  assert.equal(lastSent(fake).text, texts.onlyOwner);
});

test('гость: /model, /mute, /reset и /heartbeat set закрыты', async () => {
  const { bot, fake } = await boundBot();
  for (const command of ['/model fast', '/mute 30', '/reset', '/heartbeat set новый']) {
    await bot.handleUpdate(messageUpdate(GUEST, GUEST, command));
    assert.equal(lastSent(fake).text, texts.onlyOwner, command);
  }
});

test('гость: обычная болтовня и /whoami работают', async () => {
  const { bot, fake } = await boundBot();

  await bot.handleUpdate(messageUpdate(GUEST, GUEST, '/whoami'));
  assert.equal(lastSent(fake).text, texts.whoamiGuest.replace('{id}', GUEST));

  await bot.handleUpdate(messageUpdate(GUEST, GUEST, 'привет'));
  await fake.adapter.tasks.drain(bot.runTask, 50);
  assert.equal(lastSent(fake).text, 'ок');
});
