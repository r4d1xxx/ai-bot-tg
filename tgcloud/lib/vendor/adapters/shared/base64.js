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

export function encodeBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  return pureBase64(bytes);
}
