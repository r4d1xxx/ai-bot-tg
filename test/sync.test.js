// Защита от рассинхрона: tgcloud/lib/vendor — механическая копия исходников.
// Если core/ или config/ изменятся, а копия останется старой, тест упадёт.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vendorRoot = join(root, 'tgcloud', 'lib', 'vendor');

const PAIRS = [
  ['core', 'core'],
  ['config', 'config'],
  ['adapters/shared', 'adapters/shared'],
];

// Список файлов относительно каталога (рекурсивно, отсортированно).
function listFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      for (const nested of listFiles(full)) {
        files.push(join(entry, nested));
      }
    } else {
      files.push(entry);
    }
  }
  return files.sort();
}

test('tgcloud/lib/vendor побайтово равен исходникам', () => {
  for (const [from, to] of PAIRS) {
    const sourceDir = join(root, from);
    const vendorDir = join(vendorRoot, to);
    const sourceFiles = listFiles(sourceDir);
    const vendorFiles = listFiles(vendorDir);

    assert.deepEqual(vendorFiles, sourceFiles, 'набор файлов отличается: ' + to);
    for (const relative of sourceFiles) {
      const a = readFileSync(join(sourceDir, relative));
      const b = readFileSync(join(vendorDir, relative));
      assert.equal(a.equals(b), true, 'файл отличается: ' + to + '/' + relative);
    }
  }
});

test('vendor-модули импортируются: относительные импорты целы', async () => {
  const core = await import('../tgcloud/lib/vendor/core/index.js');
  assert.equal(typeof core.createBot, 'function');
  assert.equal(typeof core.serperSearch, 'function');

  const shared = await import('../tgcloud/lib/vendor/adapters/shared/telegram-api.js');
  assert.equal(typeof shared.createApi, 'function');
});

test('в tgcloud/ нет сгенерированных миграций: схему платформы не подтверждали', () => {
  let hasMigrations = false;
  try {
    statSync(join(root, 'tgcloud', 'migrations'));
    hasMigrations = true;
  } catch (err) {
    hasMigrations = false;
  }
  assert.equal(hasMigrations, false);
});
