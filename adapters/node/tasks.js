// Локальные задачи: тот же контракт, что на tgcloud (enqueue с задержкой,
// без отмены и без повторов), реализованный через setTimeout.
// Для корректной остановки считаем задачи «в полёте»: idle() ждёт, пока
// выполнятся уже запущенные, stop() гасит ещё не сработавшие.
export function createTasks(log) {
  let handler = null;
  let stopped = false;
  const timers = new Set();
  const running = new Set();
  // Задачи, сработавшие до setHandler: не теряем, а держим до установки.
  const deferred = [];

  function runTask(name, payload) {
    const job = (async () => {
      try {
        await handler(name, payload);
      } catch (err) {
        log.error('task_failed', err, { task: name });
      }
    })();
    running.add(job);
    job.finally(() => {
      running.delete(job);
    });
  }

  return {
    setHandler(fn) {
      handler = fn;
      if (stopped) {
        deferred.length = 0;
        return;
      }
      // Догоняем всё, что пришло раньше обработчика.
      while (deferred.length > 0) {
        const task = deferred.shift();
        runTask(task.name, task.payload);
      }
    },
    async enqueue(name, payload, opts) {
      if (stopped) {
        // После остановки задачи не принимаем: иначе работающая задача
        // поставит дочернюю уже после закрытия БД.
        log.warn('task_rejected_after_stop', { task: name });
        return false;
      }
      const delayMs = opts && typeof opts.delayMs === 'number' ? Math.max(0, opts.delayMs) : 0;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!handler) {
          // Раньше задача терялась молча. Теперь откладываем до setHandler
          // и пишем предупреждение: работа не пропадает.
          log.warn('task_deferred', { task: name });
          deferred.push({ name, payload });
          return;
        }
        runTask(name, payload);
      }, delayMs);
      timers.add(timer);
    },
    // Сколько задач ждёт таймера и сколько выполняется.
    stats() {
      return { pending: timers.size, running: running.size, deferred: deferred.length };
    },
    // Ждём завершения уже запущенных задач (новые не появляются после stop()).
    async idle() {
      while (running.size > 0) {
        await Promise.all([...running]);
      }
    },
    // Гасим необработанные таймеры; выполняющиеся доигрывают.
    stop() {
      stopped = true;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
      deferred.length = 0;
    },
  };
}
