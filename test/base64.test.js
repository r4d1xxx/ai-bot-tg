import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeBase64, decodeBase64 } from '../adapters/shared/base64.js';

test('base64: быстрый путь и чистый кодировщик дают одно и то же', () => {
  const saved = globalThis.Buffer;
  const samples = [
    new Uint8Array([]),
    new Uint8Array([0]),
    new Uint8Array([1, 2]),
    new Uint8Array([1, 2, 3]),
    new Uint8Array([1, 2, 3, 4]),
    new Uint8Array([255, 254, 253, 252, 251, 250, 249, 248]),
  ];
  for (let size = 0; size < 300; size += 7) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      bytes[i] = (i * 37 + size) % 256;
    }
    samples.push(bytes);
  }

  try {
    for (const bytes of samples) {
      const expected = saved.from(bytes).toString('base64');
      assert.equal(encodeBase64(bytes), expected, 'с Buffer');

      // Временно убираем Buffer — проверяем путь для голого V8 (tgcloud).
      globalThis.Buffer = undefined;
      const pure = encodeBase64(bytes);
      globalThis.Buffer = saved;
      assert.equal(pure, expected, 'без Buffer, длина ' + bytes.length);
    }
  } finally {
    globalThis.Buffer = saved;
  }
});

test('base64: декодер возвращает исходные байты, в том числе без Buffer', () => {
  const saved = globalThis.Buffer;
  const samples = [
    new Uint8Array([]),
    new Uint8Array([0]),
    new Uint8Array([1, 2]),
    new Uint8Array([1, 2, 3]),
    new Uint8Array([255, 254, 253, 252, 251]),
  ];
  for (let size = 0; size < 300; size += 11) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      bytes[i] = (i * 53 + size) % 256;
    }
    samples.push(bytes);
  }
  try {
    for (const bytes of samples) {
      const encoded = saved.from(bytes).toString('base64');
      assert.deepEqual(decodeBase64(encoded), bytes, 'с Buffer, длина ' + bytes.length);

      globalThis.Buffer = undefined;
      const pure = decodeBase64(encoded);
      globalThis.Buffer = saved;
      assert.deepEqual(pure, bytes, 'без Buffer, длина ' + bytes.length);
    }
  } finally {
    globalThis.Buffer = saved;
  }
});
