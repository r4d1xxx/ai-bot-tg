// B1 — склейка входящих через «поколения».
// На tgcloud таймеров нет и задачу отменить нельзя, поэтому отмена делается
// не таймером, а проверкой: каждое сообщение увеличивает счётчик gen чата,
// а задача flush сверяет свой gen с актуальным и выходит, если устарела.
// В core нет ни одного таймера — только счётчик и сравнение.
import { tuning } from '../config/config.js';

export function generationKey(chatId) {
  return 'gen:' + String(chatId);
}

// Задержка задачи: не отрицательная и не длиннее суток (ограничение платформы).
export function clampTaskDelay(delayMs) {
  const value = Number(delayMs);
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.min(value, tuning.tgcloud.taskMaxDelayMs);
}

// Текущее поколение чата (число). Отсутствие = 0.
export async function currentGeneration(kv, chatId) {
  const raw = await kv.get(generationKey(chatId));
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

// Очередь операций на каждый чат: инкремент — это read-modify-write, и при
// двух одновременных сообщениях оба вызова читали одно значение, теряя
// инкремент. Тогда «устаревшая» задача считалась актуальной и выполнялась
// дважды. Сериализуем по ключу чата: в пределах процесса гонки нет.
const chains = new Map();

function withChatLock(chatId, task) {
  const key = String(chatId);
  const previous = chains.get(key);
  const current = (previous === undefined ? Promise.resolve() : previous).then(task, task);
  // Хвост цепочки не должен «застрять» из-за ошибки одной операции.
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, tail);
  tail.then(() => {
    // Последний в очереди убирает за собой запись, чтобы не копить ключи.
    if (chains.get(key) === tail) {
      chains.delete(key);
    }
  });
  return current;
}

// Увеличить поколение на 1 и вернуть новое значение.
// Операция сериализована по чату: параллельные сообщения получают РАЗНЫЕ gen.
export async function nextGeneration(kv, chatId) {
  return withChatLock(chatId, async () => {
    const next = (await currentGeneration(kv, chatId)) + 1;
    await kv.set(generationKey(chatId), next);
    return next;
  });
}

// Устарела ли задача с этим gen.
export async function isStaleGeneration(kv, chatId, gen) {
  const current = await currentGeneration(kv, chatId);
  return current !== gen;
}

// Оформить отложенный flush: gen++ и постановка задачи с задержкой.
export async function scheduleFlush(adapter, chatId, taskName, delayMs) {
  const gen = await nextGeneration(adapter.kv, chatId);
  await adapter.tasks.enqueue(
    taskName,
    { chat_id: String(chatId), gen },
    { delayMs: clampTaskDelay(delayMs) },
  );
  return gen;
}
