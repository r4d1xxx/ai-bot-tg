// Чтение ссылок из сообщения: достаём URL и <title> страницы.
// Чистый модуль: сеть приходит аргументом (fetch), числа — из tuning.
import { tuning } from '../config/config.js';
import { timeoutSignal } from './llm.js';
import { redactError } from './redact.js';

// URL в тексте. Точка в конце фразы и скобки не входят в адрес.
const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;

// Все ссылки из текста, без хвостовой пунктуации, не больше maxLinks.
export function findLinks(text, maxLinks) {
  if (typeof text !== 'string') {
    return [];
  }
  const found = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    let url = match[0];
    // «смотри https://x.com/page.» или ...(https://x.com/a)»: убираем хвосты,
    // которые почти наверняка пунктуация, а не часть адреса.
    while (url.length > 0 && '.,;:!?)]}\'"'.includes(url[url.length - 1])) {
      url = url.slice(0, -1);
    }
    if (url.length > 0 && !found.includes(url)) {
      found.push(url);
    }
    if (found.length >= maxLinks) {
      break;
    }
  }
  return found;
}

// <title> из HTML, с грубым фолбэком на og:title. Без DOM: только строки.
export function extractTitle(html, maxChars) {
  const source = typeof html === 'string' ? html : '';
  let title = '';
  const direct = source.match(/<title[^>]*>([\s\S]*?)<\/title\s*>/i);
  if (direct) {
    title = direct[1];
  } else {
    const og = source.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i)
      || source.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["']/i);
    if (og) {
      title = og[1];
    }
  }
  title = title
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return title.length > maxChars ? title.slice(0, maxChars) : title;
}

// Заголовок одной ссылки. Ошибки не бросаем: ссылка может быть любой.
async function fetchTitle(fetch, url) {
  const L = tuning.link;
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'ai-bot-tg/1.0' },
      signal: timeoutSignal(L.timeoutMs),
    });
    if (!response || response.ok === false) {
      return { ok: false, url };
    }
    // Если сервер сам сказал, что страница огромная, не тянем её вовсе.
    const declared = response.headers && typeof response.headers.get === 'function'
      ? Number(response.headers.get('content-length'))
      : NaN;
    if (Number.isFinite(declared) && declared > L.maxBytes) {
      return { ok: false, url };
    }
    // Заголовок почти всегда в начале страницы: разбираем только начало.
    const text = typeof response.text === 'function' ? await response.text() : '';
    const title = extractTitle(String(text).slice(0, L.maxBytes), L.maxTitleChars);
    return { ok: title.length > 0, url, title };
  } catch (err) {
    void redactError(err);
    return { ok: false, url };
  }
}

// Заголовки всех ссылок сообщения: список строк «ссылка URL: заголовок».
export async function describeLinks(fetch, text) {
  const L = tuning.link;
  const links = findLinks(text, L.maxLinks);
  const out = [];
  for (const url of links) {
    const res = await fetchTitle(fetch, url);
    const title = res.ok ? res.title : L.unavailable;
    out.push(L.titlePrefix.replace('{url}', url) + title);
  }
  return out;
}
