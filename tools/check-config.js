// Проверка «мёртвых» ключей конфига: каждый ключ из tuning должен где-то читаться.
// Запуск: node tools/check-config.js   (входит в npm run check)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tuning, providers, texts, paths } from '../config/config.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Ключи, которые читаются динамически (по имени из данных), а не литералом.
const DYNAMIC = new Set(['weekdayCoef', 'initiative', 'mediaNote', 'seed']);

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

// Весь код, кроме самого конфига.
const sources = [];
for (const dir of ['core', 'adapters', 'tools', 'test']) {
  for (const file of listFiles(join(root, dir))) {
    sources.push(readFileSync(file, 'utf8'));
  }
}
const code = sources.join('\n');

function isUsed(leaf) {
  const patterns = [
    '.' + leaf + ' ',
    '.' + leaf + ')',
    '.' + leaf + ',',
    '.' + leaf + ';',
    '.' + leaf + '\n',
    '.' + leaf + '\r',
    '.' + leaf + ']',
    '.' + leaf + '.',
    '.' + leaf + '=',
  ];
  for (const pattern of patterns) {
    if (code.includes(pattern)) {
      return true;
    }
  }
  // Доступ по индексу/скобкам и вхождение в виде строки.
  if (code.includes('[' + "'" + leaf + "'" + ']') || code.includes('"' + leaf + '"')) {
    return true;
  }
  return false;
}

export function findDeadKeys(config, rootName) {
  const dead = [];
  const root = rootName === undefined ? '' : rootName;
  const walk = (node, prefix) => {
    for (const key of Object.keys(node)) {
      const path = prefix === '' ? key : prefix + '.' + key;
      const value = node[key];
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        if (!DYNAMIC.has(key) && !isUsed(key) && prefix !== '') {
          dead.push(path + ' (контейнер не читается)');
        }
        // Внутрь динамически читаемых контейнеров не спускаемся.
        if (!DYNAMIC.has(key)) {
          walk(value, path);
        }
        continue;
      }
      if (!isUsed(key)) {
        dead.push(path);
      }
    }
  };
  walk(config, root);
  return dead;
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  // Раньше проверялся только tuning. Теперь и остальные секции: mёртвый ключ
  // в providers/texts/paths выглядит так же безобидно, а ловится так же.
  const sections = [
    ['tuning', tuning],
    ['providers', providers],
    ['texts', texts],
    ['paths', paths],
  ];
  let failed = false;
  for (const [name, section] of sections) {
    const dead = findDeadKeys(section, name);
    if (dead.length === 0) {
      console.log('config.' + name + ': мёртвых ключей нет');
      continue;
    }
    failed = true;
    console.log('МЁРТВЫЕ ключи config.' + name + ' (нигде не читаются):');
    for (const key of dead) {
      console.log('  ' + key);
    }
  }
  if (failed) {
    process.exit(1);
  }
}
