// Резервная копия базы бота. data/ в git не попадает, а там вся память,
// warmth и привязка владельца: без копии потеря bot.sqlite = бот забыл всех.
//
// VACUUM INTO, а не copyFile: он делает согласованный снимок даже при
// работающем боте с WAL (в -wal лежат самые свежие строки) и сразу сжимает.
//
// Использование:
//   node tools/backup.js                 # в backups/
//   node tools/backup.js /путь/к/папке
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, tuning } from '../config/config.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = join(root, paths.dbFile);
const outDir = resolve(process.argv[2] === undefined ? join(root, 'backups') : process.argv[2]);

// Сколько копий держим: старые удаляем, чтобы диск не забивался.
const KEEP = tuning.backup.keep;
const PREFIX = 'bot-';
const SUFFIX = '.sqlite';

if (!existsSync(dbFile)) {
  console.error('Нет базы: ' + dbFile + ' (бот ещё не запускался?)');
  process.exit(1);
}

mkdirSync(outDir, { recursive: true, mode: tuning.tech.dirMode });

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const target = join(outDir, PREFIX + stamp + SUFFIX);

const db = new DatabaseSync(dbFile);
try {
  db.exec('VACUUM INTO ' + "'" + target.replace(/'/g, "''") + "'");
} finally {
  db.close();
}

// Старые копии: сортировка по имени совпадает с сортировкой по дате.
const copies = readdirSync(outDir)
  .filter((name) => name.startsWith(PREFIX) && name.endsWith(SUFFIX))
  .sort();
while (copies.length > KEEP) {
  const old = copies.shift();
  unlinkSync(join(outDir, old));
}

const size = statSync(target).size;
console.log('бэкап: ' + target + ' (' + Math.round(size / 1024) + ' КБ)');
