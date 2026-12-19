// Long polling Telegram. Только локальный адаптер: на tgcloud входящие
// приходят в handlers/, а не через опрос.
import { tuning } from '../../config/config.js';
import { redact } from '../../core/redact.js';

// Статусы, при которых опрос не имеет смысла: неверный токен или метод.
const FATAL_STATUSES = [401, 403, 404];

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal !== undefined && signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// signal (AbortSignal) позволяет остановить опрос при завершении процесса.
// kv (необязательно) хранит offset между перезапусками: без этого Telegram
// выдаёт уже обработанный апдейт снова, и бот отвечает дважды.
export async function startPolling({ fetch, token, onUpdate, log, signal, kv }) {
  const url = 'https://api.telegram.org/bot' + token + '/getUpdates';
  const timeoutSec = tuning.polling.timeoutSec + tuning.polling.pollSlackSec;
  const offsetKey = 'poll_offset';
  let offset = 0;
  if (kv !== undefined) {
    const saved = Number(await kv.get(offsetKey));
    if (Number.isFinite(saved) && saved > 0) {
      offset = saved;
    }
  }
  let backoff = tuning.polling.errorPauseMs;

  for (;;) {
    if (signal !== undefined && signal.aborted) {
      log.info('polling_stopped');
      return { stopped: true };
    }

    let data;
    try {
      // Свой таймаут запроса плюс внешний сигнал остановки.
      const timeout = AbortSignal.timeout(timeoutSec * tuning.time.second);
      const combined =
        signal !== undefined && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, timeout])
          : timeout;

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          offset,
          timeout: tuning.polling.timeoutSec,
          limit: tuning.polling.limit,
          allowed_updates: ['message', 'edited_message'],
        }),
        signal: combined,
      });
      data = await response.json();
      if (!response.ok || !data.ok) {
        // Фатальные статусы (неверный токен/метод) повторять бессмысленно:
        // лучше упасть с понятным сообщением, чем вечно крутить 401.
        if (FATAL_STATUSES.includes(response.status)) {
          log.error('poll_fatal', data.description === undefined ? 'getUpdates ' + response.status : String(data.description), {
            status: response.status,
          });
          return { fatal: response.status };
        }
        throw new Error(data.description === undefined ? 'getUpdates ' + response.status : data.description);
      }
      if (!Array.isArray(data.result)) {
        throw new Error('getUpdates: в ответе нет массива result');
      }
      // Защита от busy loop: если сервер отвечает мгновенно и пусто
      // («нет обновлений»), цикл закрутится в микротасках и не даст
      // выполниться таймерам — включая обработчик остановки.
      if (data.result.length === 0) {
        await sleep(tuning.polling.emptyPauseMs, signal);
      }
    } catch (err) {
      // Остановка — не ошибка: выходим тихо.
      if (signal !== undefined && signal.aborted) {
        log.info('polling_stopped');
        return { stopped: true };
      }
      log.error('poll_failed', redact(String(err.message || err)), { backoff_ms: backoff });
      await sleep(backoff, signal);
      backoff = Math.min(tuning.polling.maxBackoffMs, backoff * tuning.polling.backoffFactor);
      continue;
    }

    backoff = tuning.polling.errorPauseMs;
    for (const update of data.result) {
      if (signal !== undefined && signal.aborted) {
        log.info('polling_stopped');
        return { stopped: true };
      }
      // offset подтверждает обновление на стороне Telegram. Сдвигать его
      // ДО обработки нельзя: при сбое сообщение пропадёт навсегда.
      try {
        await onUpdate(update);
        const nextOffset = update.update_id + 1;
        if (kv !== undefined) {
          // Сначала сохраняем, потом двигаем рабочую переменную: если запись
          // не удалась, offset не должен «убежать» вперёд.
          try {
            await kv.set(offsetKey, nextOffset);
          } catch (err) {
            log.warn('poll_offset_save_failed', { message: String(err && err.message) });
          }
        }
        offset = nextOffset;
      } catch (err) {
        // Апдейт не подтверждаем. ВАЖНО: прерываем пачку целиком.
        // Иначе следующий успешный апдейт сдвинет offset через пропущенный,
        // и Telegram больше никогда его не доставит.
        log.error('update_failed', err, { update_id: update.update_id, retry: true });
        await sleep(tuning.polling.updateFailPauseMs, signal);
        break;
      }
    }
  }
}
