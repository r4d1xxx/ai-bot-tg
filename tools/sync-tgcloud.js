// Копирует общий код (core, config, adapters/shared) внутрь tgcloud/lib/vendor,
// чтобы tgcloud/ был самодостаточным для деплоя.
// Запуск: npm run sync
// Схему БД для tgcloud этот скрипт НЕ генерирует: формат schema.js платформы
// не подтверждён, миграции — часть билда 5.
import { cpSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vendor = join(root, 'tgcloud', 'lib', 'vendor');

// Структура vendor повторяет исходную, чтобы относительные импорты внутри
// модулей (например, '../config/config.js') продолжали работать без правок.
export const VENDOR_MAP = [
  ['core', 'core'],
  ['config', 'config'],
  ['adapters/shared', 'adapters/shared'],
];

rmSync(vendor, { recursive: true, force: true });
mkdirSync(vendor, { recursive: true });
for (const [from, to] of VENDOR_MAP) {
  cpSync(join(root, from), join(vendor, to), { recursive: true });
}

console.log('tgcloud/lib/vendor обновлён: ' + VENDOR_MAP.map((pair) => pair[1]).join(', '));
