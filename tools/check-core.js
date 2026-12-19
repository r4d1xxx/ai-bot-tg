// Проверка запретов для core/:
//  1) в коде нет node:, setTimeout, clearTimeout, axios, telegraf, grammy, process., require();
//  2) нет числовых литералов, кроме 0 и 1 (все числа поведения — в config.tuning).
// Запуск: npm run check   (или node tools/check-core.js)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const FORBIDDEN = [
  'node:',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'setImmediate',
  'axios',
  'telegraf',
  'grammy',
  'process.',
  'require(',
];

// Убирает комментарии, строковые и регулярные литералы, чтобы искать числа только в коде.
export function stripLiterals(source) {
  let out = '';
  let index = 0;
  const stack = [];
  let mode = 'code';
  let lastSignificant = '';
  // После этих символов «/» начинает регулярное выражение, а не деление.
  const REGEX_START = '(,=:[!&|?{};+-*%<>~^';

  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];

    if (mode === 'code') {
      if (char === '/' && next === '/') {
        mode = 'line';
        index += 2;
        continue;
      }
      if (char === '/' && next === '*') {
        mode = 'block';
        index += 2;
        continue;
      }
      if (char === '/' && (lastSignificant === '' || REGEX_START.includes(lastSignificant))) {
        mode = 'regex';
        index += 1;
        continue;
      }
      if (char === '"' || char === "'") {
        mode = char;
        index += 1;
        continue;
      }
      if (char === '`') {
        stack.push('`');
        mode = 'template';
        index += 1;
        continue;
      }
      if (char === '}' && stack.length > 0 && stack[stack.length - 1] === '${') {
        stack.pop();
        mode = 'template';
        index += 1;
        continue;
      }
      out += char;
      if (char.trim().length > 0) {
        lastSignificant = char;
      }
      index += 1;
      continue;
    }

    if (mode === 'line') {
      if (char === '\n') {
        mode = 'code';
        out += char;
      }
      index += 1;
      continue;
    }

    if (mode === 'block') {
      if (char === '*' && next === '/') {
        mode = 'code';
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }

    if (mode === 'regex') {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '[') {
        // Внутри класса символов «/» не завершает регулярку.
        index += 1;
        while (index < source.length && source[index] !== ']') {
          index += source[index] === '\\' ? 2 : 1;
        }
        index += 1;
        continue;
      }
      if (char === '/') {
        mode = 'code';
        lastSignificant = '/';
      }
      index += 1;
      continue;
    }

    if (mode === 'template') {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '$' && next === '{') {
        stack.push('${');
        mode = 'code';
        index += 2;
        continue;
      }
      if (char === '`') {
        stack.pop();
        mode = 'code';
        index += 1;
        continue;
      }
      index += 1;
      continue;
    }

    // Обычная строка в кавычках.
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === mode) {
      mode = 'code';
    }
    index += 1;
  }

  return out;
}

function listFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      for (const nested of listFiles(full)) {
        files.push(nested);
      }
    } else if (entry.endsWith('.js')) {
      files.push(full);
    }
  }
  return files;
}

// Числовой литерал, не являющийся частью имени или свойства (.5, 1e3, 0x1F).
const NUMBER_PATTERN = /(?<![\w$.])(\d+(?:\.\d+)?|0[xX][0-9a-fA-F]+)/g;

export function scanCore(dir) {
  const violations = [];
  for (const file of listFiles(dir)) {
    const source = readFileSync(file, 'utf8');
    const code = stripLiterals(source);

    for (const token of FORBIDDEN) {
      if (source.includes(token)) {
        violations.push(file + ': запрещённый токен "' + token + '"');
      }
    }

    const lines = code.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const matches = lines[i].match(NUMBER_PATTERN);
      if (!matches) {
        continue;
      }
      for (const value of matches) {
        if (value !== '0' && value !== '1') {
          violations.push(file + ': число ' + value + ' (строка ' + (i + 1) + ')');
        }
      }
    }
  }
  return violations;
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const violations = scanCore(join(root, 'core'));
  if (violations.length === 0) {
    console.log('core/: запретов не найдено (' + FORBIDDEN.join(', ') + ', числа кроме 0/1)');
  } else {
    console.log('НАРУШЕНИЯ в core/:');
    for (const violation of violations) {
      console.log('  ' + violation);
    }
    process.exit(1);
  }
}
