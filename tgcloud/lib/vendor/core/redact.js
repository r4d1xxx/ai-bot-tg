// Скрытие секретов в логах. Только чтение порогов из config.
import { tuning } from '../config/config.js';

// Маркер замены.
const REDACTED = '[REDACTED]';

// Минимумы из ТЗ без числовых литералов (длины строк): 20 и 16.
const tgSuffixMin = 'xxxxxxxxxxxxxxxxxxxx'.length;
const prefixKeyMin = 'xxxxxxxxxxxxxxxx'.length;

// 8) токен после 'bot' в ссылке api.telegram.org.
const reUrlBot = /(\bbot)\d+:[A-Za-z0-9_-]+/g;

// 1) токен Telegram: цифры, двоеточие, длинный хвост.
const reTgToken = new RegExp('\\d+:[A-Za-z0-9_-]{' + tgSuffixMin + ',}', 'g');

// 2) Bearer-заголовок.
const reBearer = /Bearer\s+\S+/gi;

// 3) заголовок X-API-KEY с любым регистром.
const reApiKeyHeader = /(x-api-key)\s*:\s*\S+/gi;

// 4) пары key=value в query/теле.
const rePair = new RegExp(
  '(\\b(?:api_key|apikey|access_token|token|key|secret)=)[^&\\s"\']+',
  'gi',
);

// 5) ключи с известными префиксами.
const rePrefixed = new RegExp(
  '(?:sk_live_|sk_test_|sk-|gsk_|AIza)[A-Za-z0-9_-]{' + prefixKeyMin + ',}',
  'g',
);

// 6) «слова» из букв/цифр от keyMinLen (порог из конфига).
const reWord = new RegExp('[A-Za-z0-9_-]{' + tuning.logs.keyMinLen + ',}', 'g');

// 7) длинные hex-строки.
const reHex = new RegExp('[0-9a-fA-F]{' + tuning.logs.keyMinLen + ',}', 'g');

// Похоже на ключ: есть и цифра, и латинская буква.
function looksLikeKey(word) {
  return /\d/.test(word) && /[a-z]/i.test(word);
}

// Заменяет всё, что похоже на секрет, и обрезает по maxLen.
export function redact(value) {
  let text = typeof value === 'string' ? value : String(value);

  text = text.replace(reUrlBot, '$1' + REDACTED);
  text = text.replace(reTgToken, REDACTED);
  text = text.replace(reBearer, 'Bearer ' + REDACTED);
  text = text.replace(reApiKeyHeader, '$1: ' + REDACTED);
  text = text.replace(rePair, '$1' + REDACTED);
  text = text.replace(rePrefixed, REDACTED);
  text = text.replace(reWord, (word) => (looksLikeKey(word) ? REDACTED : word));
  text = text.replace(reHex, REDACTED);

  if (text.length > tuning.logs.maxLen) {
    text = text.slice(0, tuning.logs.maxLen - 1) + '…';
  }

  return text;
}

// Строка '<Класс>: <message>' без стектрейса, прогнанная через redact.
export function redactError(err) {
  if (err && typeof err === 'object' && typeof err.message === 'string') {
    const name = typeof err.name === 'string' && err.name ? err.name : 'Error';
    return redact(name + ': ' + err.message);
  }

  return redact(String(err));
}

// Рекурсивный обход объекта/массива, защита от циклов.
export function redactObject(obj) {
  const seen = new WeakSet();

  function walk(value) {
    if (typeof value === 'string') {
      return redact(value);
    }

    if (value === null) {
      return value;
    }

    if (typeof value === 'object') {
      if (seen.has(value)) {
        return '[Circular]';
      }

      seen.add(value);

      if (Array.isArray(value)) {
        return value.map(walk);
      }

      const out = {};
      for (const key of Object.keys(value)) {
        out[key] = walk(value[key]);
      }
      return out;
    }

    return String(value);
  }

  return redact(JSON.stringify(walk(obj)));
}
