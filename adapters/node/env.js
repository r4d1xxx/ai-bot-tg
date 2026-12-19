// Секреты только из окружения и .env. Никаких значений в коде.
import { readFileSync, existsSync } from 'node:fs';

// Срезает inline-комментарий: « #» вне кавычек.
// «abc # comment» -> «abc», «"abc # not" # comment» -> «"abc # not"».
function stripInlineComment(value) {
  let quote = null;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (i === 0 || value[i - 1] === ' ' || value[i - 1] === '\t')) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

// Разбор .env: KEY=VALUE, export, inline-комментарии, кавычки.
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text).split('\n')) {
    let line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    // Поддержка «export KEY=VALUE»: иначе ключ получался «export BOT_TOKEN».
    if (line.startsWith('export ')) {
      line = line.slice('export '.length).trim();
    }
    const eq = line.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    let value = stripInlineComment(line.slice(eq + 1));
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"));
    if (quoted && value.length >= 2) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

// Переменные окружения важнее файла .env.
export function loadEnv(file) {
  const fromFile = existsSync(file) ? parseEnvFile(readFileSync(file, 'utf8')) : {};
  return Object.assign({}, fromFile, process.env);
}

// Достаёт секрет по имени переменной. В логи не попадает.
export function createSecretGetter(env) {
  return function getSecret(name) {
    const value = env[name];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
}
