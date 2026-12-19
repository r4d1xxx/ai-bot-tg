// B3 — веб-поиск через Serper.dev. Один HTTP-запрос, кэш в kv на сутки.
// URL и имя переменной с ключом — в config.search, числа — в config.tuning.search.
// Повтор на сетевые ошибки делает конвейер (задачей 'llm-retry'), здесь — одна попытка.
import { tuning, search as searchConfig } from '../config/config.js';
import { hashHex } from './bytes.js';
import { redactError } from './redact.js';
import { timeoutSignal } from './llm.js';

// Запрос приводим к одному виду: пробелы по краям и регистр не должны
// тратить кредиты дважды.
export function normalizeQuery(query) {
  return String(query).trim().toLowerCase();
}

// Ключ кэша: префикс + короткий хеш (16 hex-символов).
// Длинный hex от самого запроса не годится: на tgcloud ключ kv <= 128 символов,
// а кириллический запрос давал бы сотни символов.
export function searchCacheKey(query) {
  return 'search:' + hashHex(normalizeQuery(query));
}

// Компактная выдача для LLM: "1. <title> — <snippet> (<link>)", топ-N.
export function formatResults(organic) {
  const S = tuning.search;
  const lines = [];
  let total = 0;
  for (const item of organic) {
    if (lines.length >= S.topN) {
      break;
    }
    // Мусор в выдаче (null, строка, число) — пропускаем, а не падаем.
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const title = String(item.title === undefined ? '' : item.title).trim();
    const link = String(item.link === undefined ? '' : item.link).trim();
    let snippet = String(item.snippet === undefined ? '' : item.snippet).trim();
    if (snippet.length > S.snippetMaxChars) {
      snippet = snippet.slice(0, S.snippetMaxChars) + '…';
    }
    const line = lines.length + 1 + '. ' + title + ' — ' + snippet + ' (' + link + ')';
    // +1 на разделитель '\n': лимит должен соблюдаться для ИТОГОВОЙ строки.
    const extra = lines.length > 0 ? 1 : 0;
    if (total + extra + line.length > S.totalMaxChars) {
      break;
    }
    lines.push(line);
    total += extra + line.length;
  }
  return lines.join('\n');
}

// Один запрос к Serper. Возвращает { ok, text, cached, results } либо { ok: false, kind, retryable, message }.
export async function serperSearch(input) {
  const { fetch, kv, getSecret, query } = input;
  const S = tuning.search;

  const key = getSecret(searchConfig.apiKeyEnv);
  if (!key) {
    return { ok: false, kind: 'no_key', retryable: false, message: 'нет ключа ' + searchConfig.apiKeyEnv };
  }

  const cacheKey = searchCacheKey(query);
  // Кэш не должен ломать поиск: любая ошибка kv — просто «мимо кэша».
  let cached = null;
  try {
    cached = await kv.get(cacheKey);
  } catch (err) {
    cached = null;
  }
  if (cached && typeof cached === 'object' && typeof cached.text === 'string') {
    return { ok: true, text: cached.text, cached: true, results: cached.results === undefined ? [] : cached.results };
  }

  let response;
  try {
    response = await fetch(searchConfig.url, {
      method: 'POST',
      headers: {
        'X-API-KEY': key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        q: query,
        num: S.num,
        gl: searchConfig.gl,
        hl: searchConfig.hl,
      }),
      signal: timeoutSignal(S.timeoutMs),
    });
  } catch (err) {
    return { ok: false, kind: 'network', retryable: true, message: redactError(err) };
  }

  const status = response.status;
  // 4xx не ретраим (кредиты), 5xx — можно повторить.
  if (!response.ok) {
    return {
      ok: false,
      kind: 'http',
      status,
      retryable: status >= S.serverErrorStatus,
      message: 'serper http ' + status,
    };
  }

  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > S.maxResponseBytes) {
    return { ok: false, kind: 'too_big', retryable: false, message: 'ответ поиска слишком большой' };
  }

  let data;
  try {
    data = await response.json();
  } catch (err) {
    return { ok: false, kind: 'parse', retryable: false, message: redactError(err) };
  }

  const organic = data && Array.isArray(data.organic) ? data.organic : [];
  const text = formatResults(organic);
  const results = organic.slice(0, S.topN);
  try {
    await kv.set(cacheKey, { text, results }, { ttlMs: S.cacheTtlMs });
  } catch (err) {
    // Не смогли закэшировать — не страшно, результат уже есть.
  }
  return { ok: true, text, cached: false, results };
}
