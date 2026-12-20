// Долговременные факты о собеседнике: короткие строки, которые модель
// дописывает сама через тег <fact>...</fact>. В отличие от summary их никто
// не сжимает, поэтому они не «размываются» при переполнении истории.
// Чистый модуль: БД приходит аргументом.
import * as repo from './db.js';
import { hashHex } from './bytes.js';

const PREFIX = 'fact:';

function factKey(chatId, fact) {
  // Короткий хеш: ключ kv-подобный, сам факт лежит в значении.
  return PREFIX + chatId + ':' + hashHex(fact);
}

// Все факты чата в порядке добавления (id строки растёт).
export async function listFacts(db, chatId, max) {
  const keys = await repo.listStateKeysByPrefix(db, PREFIX + chatId + ':');
  const facts = [];
  for (const key of keys) {
    const value = await repo.getState(db, key);
    if (typeof value === 'string' && value.length > 0) {
      facts.push(value);
    }
  }
  return max === undefined ? facts : facts.slice(-max);
}

// Добавить факт. Возвращает false, если такой уже есть или список полон.
export async function addFact(db, chatId, fact, opts) {
  const clean = String(fact).trim().replace(/\s+/g, ' ');
  if (clean.length === 0 || clean.length > opts.maxChars) {
    return false;
  }
  const key = factKey(chatId, clean);
  if ((await repo.getState(db, key)) !== null) {
    return false;
  }
  const existing = await listFacts(db, chatId);
  if (existing.length >= opts.maxFacts) {
    // Самый старый уходит: факты короткие, а место ограничено.
    const firstKey = factKey(chatId, existing[0]);
    await repo.deleteState(db, firstKey);
  }
  await repo.setState(db, key, clean);
  return true;
}
