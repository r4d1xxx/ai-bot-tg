// Пересчёт UTC -> локальное время по IANA-поясу.
// Чистый модуль: используется только Intl (стандарт JS), без Node и платформы.
// Все «дни недели» и «ночные окна» считаются по ЛОКАЛЬНОЙ дате, не по UTC.
import { tuning } from '../config/config.js';

const WEEKDAY_BY_SHORT = {
  sun: 'sun',
  mon: 'mon',
  tue: 'tue',
  wed: 'wed',
  thu: 'thu',
  fri: 'fri',
  sat: 'sat',
};

const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// Форматтер даты словами кэшируем: он тяжёлый в создании.
let dateFormatter = null;

// Дата словами: «19 декабря 2026». Для промпта — чтобы модель знала,
// какой сегодня день, а не только час. Собираем из частей Intl, чтобы
// не держать свой список месяцев и не зависеть от порядка слов в локали.
export function formatDate(local) {
  // Неполный объект (например, в тестах передают только hm и weekday):
  // даты нет — пусть решает вызывающий, что подставлять.
  if (
    !Number.isFinite(local.year) ||
    !Number.isFinite(local.month) ||
    !Number.isFinite(local.day)
  ) {
    return '';
  }
  if (dateFormatter === null) {
    dateFormatter = new Intl.DateTimeFormat('ru-RU', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }
  const asUtc = new Date(Date.UTC(local.year, local.month - 1, local.day));
  const parts = {};
  for (const part of dateFormatter.formatToParts(asUtc)) {
    parts[part.type] = part.value;
  }
  if (!parts.day || !parts.month || !parts.year) {
    return local.dateKey;
  }
  return parts.day + ' ' + parts.month + ' ' + parts.year;
}

// Форматтеры кэшируем по поясу — они тяжёлые в создании.
const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

// Разбирает результат Intl в плоскую карту { year, month, day, hour, minute, weekday }.
function partsToMap(parts) {
  const map = {};
  for (const part of parts) {
    map[part.type] = part.value;
  }
  return map;
}

// Собирает итоговый объект из карты частей.
function buildLocal(map, utcMs, fallback) {
  const weekday = WEEKDAY_BY_SHORT[String(map.weekday || '').toLowerCase()];
  let weekdayKey = weekday;
  if (!weekdayKey) {
    // На случай нестандартного вывода Intl — берём день недели из UTC-даты.
    weekdayKey = WEEKDAY_KEYS[new Date(utcMs).getUTCDay()];
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    weekday: weekdayKey,
    dateKey: map.year + '-' + map.month + '-' + map.day,
    hm: map.hour + ':' + map.minute,
    fallback,
  };
}

// Русское склонение после числа: 1 час, 2 часа, 5 часов.
// Хвосты 11..14 всегда «часов» — исключение из правила последних цифр.
export function plural(n, one, few, many) {
  const P = tuning.tech.plural;
  const lastTwo = n % P.hundred;
  const last = n % P.tens;
  if (lastTwo >= P.teenFrom && lastTwo <= P.teenTo) {
    return many;
  }
  if (last === 1) {
    return one;
  }
  if (last >= P.fewFrom && last <= P.fewTo) {
    return few;
  }
  return many;
}

// Сколько прошло времени словами: «3 часа», «2 дня 5 часов», «45 минут».
// Нужно для промпта инициативы: модель должна понимать, давно ли молчат,
// а не видеть только часы на часах.
export function formatSpan(ms) {
  const T = tuning.time;
  const minutesPerHour = T.hour / T.minute;
  const hoursPerDay = T.day / T.hour;
  const totalMinutes = Math.floor(ms / T.minute);
  if (totalMinutes < 1) {
    return 'меньше минуты';
  }
  if (totalMinutes < minutesPerHour) {
    return totalMinutes + ' ' + plural(totalMinutes, 'минуту', 'минуты', 'минут');
  }
  const totalHours = Math.floor(totalMinutes / minutesPerHour);
  if (totalHours < hoursPerDay) {
    return totalHours + ' ' + plural(totalHours, 'час', 'часа', 'часов');
  }
  const days = Math.floor(totalHours / hoursPerDay);
  const hours = totalHours - days * hoursPerDay;
  const dayText = days + ' ' + plural(days, 'день', 'дня', 'дней');
  if (hours > 0) {
    return dayText + ' ' + hours + ' ' + plural(hours, 'час', 'часа', 'часов');
  }
  return dayText;
}

// utcMs (мс epoch) + IANA-пояс -> локальные части даты.
export function toLocalParts(utcMs, timeZone) {
  const date = new Date(utcMs);
  try {
    return buildLocal(partsToMap(formatterFor(timeZone).formatToParts(date)), utcMs, false);
  } catch (err) {
    // Неизвестный пояс — не падаем, отдаём UTC и помечаем fallback.
    return buildLocal(partsToMap(formatterFor('UTC').formatToParts(date)), utcMs, true);
  }
}

// Ключ локального дня 'YYYY-MM-DD' — по нему считаются дневные лимиты.
export function localDayKey(utcMs, timeZone) {
  return toLocalParts(utcMs, timeZone).dateKey;
}
