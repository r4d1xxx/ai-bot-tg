// Планировщик тиков инициативы для локального запуска.
//
// На tgcloud тики приходят из schedules (cron UTC, */5). Локально мы делаем
// то же самое своими руками: после завершения тика ставим следующий.
// Это не setInterval: перепланирование идёт ПОСЛЕ выполнения, поэтому тики
// не накапливаются, если один прогон длился дольше шага. Отмены задач нет
// (как на платформе), поэтому остановка — флагом.
import { tuning, tasks as taskNames } from '../../config/config.js';

// Шаг тика в миллисекундах — из конфига, без чисел в коде.
export function tickIntervalMs() {
  return tuning.initiative.tickIntervalMinutes * tuning.time.minute;
}

// Ставит задачу tick и умеет ставить следующую после выполнения.
export function startTicker(options) {
  const { tasks, log } = options;
  const intervalMs = options.intervalMs === undefined ? tickIntervalMs() : options.intervalMs;
  let stopped = false;
  let scheduled = 0;
  let completed = 0;

  async function schedule() {
    if (stopped) {
      return false;
    }
    scheduled += 1;
    try {
      await tasks.enqueue(taskNames.tick, { tick: scheduled }, { delayMs: intervalMs });
      return true;
    } catch (err) {
      log.error('tick_schedule_failed', err);
      return false;
    }
  }

  return {
    intervalMs,
    start() {
      return schedule();
    },
    // Вызывается после того, как тик реально отработал.
    async afterRun() {
      if (stopped) {
        return false;
      }
      completed += 1;
      return schedule();
    },
    stats() {
      return { scheduled, completed, stopped, intervalMs };
    },
    stop() {
      stopped = true;
    },
  };
}

// Защита от двойной установки: два планировщика дали бы двойные тики
// (и двойные инициативы), а по логам это выглядело бы как случайность.
const installed = new WeakSet();

// Полная обвязка, которую использует main.js: обработчик задач + первый тик.
// Возвращает ticker и сам обработчик. Обработчик wiring'ится либо через
// options.setHandler, либо через tasks.setHandler, если он есть
// (на tgcloud setHandler нет — там роль диспетчера играет файл tasks/tick.js).
export async function installTickSchedule(options) {
  const { bot, tasks, log } = options;
  if (installed.has(tasks)) {
    throw new Error('installTickSchedule: расписание уже установлено для этого адаптера');
  }
  installed.add(tasks);

  const ticker = startTicker({ tasks, log, intervalMs: options.intervalMs });

  // Перепланирование ОБЯЗАТЕЛЬНО в finally: если тик бросит исключение
  // (например, «database is not open»), расписание должно выжить.
  // Иначе один сбой убивает инициативу до перезапуска процесса.
  const handler = async (name, payload) => {
    try {
      return await bot.runTask(name, payload);
    } finally {
      if (name === taskNames.tick) {
        await ticker.afterRun();
      }
    }
  };

  const setHandler =
    typeof options.setHandler === 'function'
      ? options.setHandler
      : typeof tasks.setHandler === 'function'
        ? tasks.setHandler.bind(tasks)
        : null;
  if (setHandler === null) {
    throw new TypeError('installTickSchedule: некуда повесить обработчик (нет setHandler)');
  }
  setHandler(handler);
  await ticker.start();
  return { ticker, handler };
}
