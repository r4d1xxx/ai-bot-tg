// Логи с обязательной redaction: секреты не должны попадать в вывод.
import { redact, redactError, redactObject } from './redact.js';

// Ошибка адаптера { status, description } -> короткая строка для лога.
export function describeApiError(error) {
  if (!error) {
    return 'unknown';
  }
  if (typeof error === 'string') {
    return error;
  }
  const status = error.status === undefined ? '' : error.status + ' ';
  let description = 'unknown';
  if (typeof error.description === 'string') {
    description = error.description;
  } else if (typeof error.message === 'string') {
    description = error.message;
  }
  return String(status) + String(description);
}

// sink — функция вывода (console.log на node, платформенный лог на tgcloud).
export function createLogger(sink) {
  function line(level, event, tail) {
    sink('[' + level + '] ' + event + (tail.length > 0 ? ' ' + tail : ''));
  }
  return {
    info(event, data) {
      line('info', event, data === undefined ? '' : redactObject(data));
    },
    warn(event, data) {
      line('warn', event, data === undefined ? '' : redactObject(data));
    },
    error(event, err, data) {
      const tail = redactError(err) + (data === undefined ? '' : ' ' + redactObject(data));
      line('error', event, redact(tail));
    },
  };
}
