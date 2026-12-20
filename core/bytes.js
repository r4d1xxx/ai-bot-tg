// Технические помощники для байтов: hex, UTF-8, склейка.
// Чистый модуль: TextEncoder — стандарт JS, не Node и не платформа.
import { tuning } from '../config/config.js';

// Байты -> hex-строка (для безопасных ключей kv: только [0-9a-f]).
export function toHex(bytes) {
  let out = '';
  for (const b of bytes) {
    out += b.toString(tuning.tech.hexRadix).padStart(tuning.tech.hexPad, '0');
  }
  return out;
}

// Строка -> UTF-8 байты.
export function utf8Bytes(str) {
  return new TextEncoder().encode(String(str));
}

// Байты -> строка UTF-8. fatal: false — битый байт не бросает исключение,
// а превращается в замену: текст файла не обязан быть валидным UTF-8.
export function utf8Text(bytes) {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

// Хеш FNV-1a на 32 бита с произвольным начальным значением.
// Нужен для коротких ключей kv: длина ключа на платформе ограничена.
export function hash32(str, seed) {
  let hash = seed >>> 0;
  for (const byte of utf8Bytes(str)) {
    hash ^= byte;
    hash = Math.imul(hash, tuning.tech.hashPrime) >>> 0;
  }
  return hash;
}

// Короткий детерминированный хеш строки: два независимых хеша -> 16 hex-символов.
export function hashHex(str) {
  const a = hash32(str, tuning.tech.hashOffsetA)
    .toString(tuning.tech.hexRadix)
    .padStart(tuning.tech.hashPad, '0');
  const b = hash32(str, tuning.tech.hashOffsetB)
    .toString(tuning.tech.hexRadix)
    .padStart(tuning.tech.hashPad, '0');
  return a + b;
}

// Склейка нескольких Uint8Array в один.
export function concatBytes(parts) {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
