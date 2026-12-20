// base64 для байтов. На Node — быстрый путь через Buffer, на голом V8 (tgcloud)
// — собственный кодировщик без платформенных API.
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Технические константы кодировщика (не поведение бота): по 6 бит на символ.
const SEXTET = 6;
const MASK = 63;
const TRIPLE = 3;
const SHIFT_1 = TRIPLE * SEXTET; // 18
const SHIFT_2 = 2 * SEXTET; // 12
const SHIFT_3 = SEXTET; // 6
const BYTE = 8;
const BYTE_MASK = (1 << BYTE) - 1; // 255: сколько влезает в один байт

function sextet(value, shift) {
  return ALPHABET[(value >> shift) & MASK];
}

function pureBase64(bytes) {
  let out = '';
  let index = 0;
  while (index + TRIPLE - 1 < bytes.length) {
    const value = (bytes[index] << (BYTE * 2)) | (bytes[index + 1] << BYTE) | bytes[index + 2];
    out += sextet(value, SHIFT_1) + sextet(value, SHIFT_2) + sextet(value, SHIFT_3) + sextet(value, 0);
    index += TRIPLE;
  }

  const rest = bytes.length - index;
  if (rest === 1) {
    const value = bytes[index] << (BYTE * 2);
    out += sextet(value, SHIFT_1) + sextet(value, SHIFT_2) + '==';
  } else if (rest === 2) {
    const value = (bytes[index] << (BYTE * 2)) | (bytes[index + 1] << BYTE);
    out += sextet(value, SHIFT_1) + sextet(value, SHIFT_2) + sextet(value, SHIFT_3) + '=';
  }
  return out;
}

// Обратное: base64 -> байты. Нужен, чтобы прочитать текст присланного файла:
// api отдаёт base64, а модели нужна строка.
export function decodeBase64(text) {
  const source = String(text);
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(source, 'base64'));
  }
  const clean = source.replace(/[^A-Za-z0-9+/]/g, '');
  const sextets = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index >= 0) {
      sextets.push(index);
    }
  }
  const out = new Uint8Array(Math.floor((sextets.length * SEXTET) / BYTE));
  let bits = 0;
  let buffer = 0;
  let offset = 0;
  for (const value of sextets) {
    buffer = (buffer << SEXTET) | value;
    bits += SEXTET;
    if (bits >= BYTE) {
      bits -= BYTE;
      out[offset] = (buffer >> bits) & BYTE_MASK;
      offset += 1;
      // Оставляем только недособранный хвост: иначе buffer растёт
      // бесконечно и старшие биты теряются при сдвиге.
      buffer &= (1 << bits) - 1;
    }
  }
  return out.slice(0, offset);
}

export function encodeBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  return pureBase64(bytes);
}
