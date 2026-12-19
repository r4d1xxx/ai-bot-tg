// Обещание с таймаутом: шаг остановки не должен вешать процесс навсегда.
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('шаг остановки не уложился в ' + ms + ' мс'));
    }, ms);
    // НЕ unref: этот таймер должен удерживать процесс, пока идёт остановка.
    // Иначе при зависшем шаге без активных handles процесс завершится
    // раньше, и следующие шаги очистки (закрытие БД) не выполнятся.
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// Корректная остановка процесса: SIGINT (Ctrl+C) и SIGTERM (systemd, docker stop).
// Шаги выполняются по порядку. Повторный сигнал не повторяет шаги, но
// ФОРСИРУЕТ выход: если штатная остановка зависла, второй Ctrl+C должен сработать.
export function createShutdown(options) {
  const { log, steps, exit } = options;
  const stepTimeoutMs = options.stepTimeoutMs === undefined ? 5000 : options.stepTimeoutMs;
  const forceExitCode = options.forceExitCode === undefined ? 1 : options.forceExitCode;
  let running = null;
  let signaled = 0;
  let failed = false;

  // Не async: running выставляется СИНХРОННО, иначе два сигнала подряд
  // (без await между ними) оба увидели бы running === null и запустили шаги дважды.
  function run(signal) {
    signaled += 1;
    if (running !== null) {
      if (signaled >= 2) {
        log.warn('shutdown_forced', { signal, signaled });
        if (typeof exit === 'function') {
          exit(forceExitCode);
        }
      }
      return running;
    }
    running = (async () => {
      log.info('shutdown_start', { signal });
      const results = [];
      for (const step of steps) {
        try {
          await withTimeout(step(), stepTimeoutMs);
          results.push({ ok: true });
        } catch (err) {
          // Одна упавшая или зависшая ступень не должна мешать закрыть остальное.
          log.error('shutdown_step_failed', err);
          results.push({ ok: false });
        }
      }
      log.info('shutdown_done', { signal, steps: results.length });
      if (typeof exit === 'function') {
        exit(failed ? forceExitCode : 0);
      }
      return results;
    })();
    return running;
  }

  return {
    run,
    isRunning() {
      return running !== null;
    },
    // Фатальная ошибка (например, неверный токен): выйти с ненулевым кодом.
    markFailed() {
      failed = true;
    },
  };
}

// Что означает результат цикла опроса. Только РЕШЕНИЕ, без побочных действий:
// остановку запускает вызывающий код ПОСЛЕ того, как показал сообщение.
// Раньше эта функция сама звала shutdown, а тот внутри вызывает process.exit —
// и подсказка пользователю «проверь BOT_TOKEN» оказывалась недостижимой.
//   result.fatal   -> бот не может принимать сообщения: остановиться с объяснением
//   result.stopped -> штатная остановка по сигналу: ничего дополнительно не делать
export function handlePollResult(result) {
  if (result !== null && typeof result === 'object' && result.fatal !== undefined) {
    return {
      outcome: 'fatal',
      status: result.fatal,
      message:
        'Опрос Telegram остановлен: сервер ответил ' +
        result.fatal +
        '. Проверь BOT_TOKEN в .env — с ним бот не может принимать сообщения.',
    };
  }
  return { outcome: 'stopped', status: null, message: null };
}

// Применить решение по результату опроса: сначала сообщение, потом остановка.
// Вынесено отдельно, чтобы тест мог проверить ПОРЯДОК и сам факт подключения:
// main.js обязан вызывать именно эту функцию, а не решать всё инлайном.
//   applyPollDecision(decision, { shutdown, print, log })
//     print(message) вызывается ДО shutdown.run: иначе process.exit съест текст.
export async function applyPollDecision(decision, options) {
  const { shutdown, print, log } = options;
  if (decision === null || typeof decision !== 'object' || decision.outcome !== 'fatal') {
    return 'stopped';
  }
  if (typeof log === 'object' && log !== null && typeof log.error === 'function') {
    log.error('poll_fatal_stop', new Error('telegram http ' + decision.status), {
      status: decision.status,
    });
  }
  // Сначала объясняем пользователю, ЧТО случилось.
  print(decision.message);
  // И только потом гасим бота. Фатальная ошибка — это не штатная остановка:
  // ненулевой код нужен, чтобы это увидели systemd/docker и скрипты.
  shutdown.markFailed();
  await shutdown.run('fatal-poll');
  return 'fatal';
}

// Вешает обработчики на оба сигнала. processLike — обычно global process,
// в тестах — EventEmitter.
export function registerSignalHandlers(options) {
  const { processLike, shutdown, log } = options;
  const signals = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) {
    processLike.on(signal, () => {
      shutdown.run(signal).catch((err) => {
        log.error('shutdown_failed', err);
      });
    });
  }
  return signals;
}
