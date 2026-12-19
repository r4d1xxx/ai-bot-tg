// Доступ собеседников: владелец отдельно от списка разрешённых пользователей.
import * as repo from './db.js';

export function validUserId(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

export async function isOwner(db, userId) {
  const owner = await repo.getState(db, 'owner_id');
  return owner !== null && String(owner) === String(userId);
}

export async function hasAccess(db, userId) {
  return (await isOwner(db, userId)) || (await repo.getState(db, 'access:' + userId)) === true;
}

export async function canUseChat(db, chatId) {
  const id = String(chatId);
  const userId = await repo.getState(db, 'chat_user:' + id);
  // Совместимость с личным чатом владельца из базы до появления списка доступа.
  if (userId === null) {
    return isOwner(db, id);
  }
  if (await isOwner(db, userId)) {
    return true;
  }
  return id === String(userId) && (await hasAccess(db, userId));
}

export async function listAccess(db) {
  const keys = await repo.listStateKeysByPrefix(db, 'access:');
  const ids = [];
  for (const key of keys) {
    if ((await repo.getState(db, key)) === true) {
      ids.push(key.slice('access:'.length));
    }
  }
  return ids.sort();
}
