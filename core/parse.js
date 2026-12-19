// Разбор ответов модели и телеграм-команд. Чистый модуль без импортов.

// Регулярка тега <search>...</search>: регистр и пробелы внутри скобок допустимы.
function searchTagPattern() {
  return /<\s*search\s*>([\s\S]*?)<\s*\/\s*search\s*>/gi;
}

// Открывающих и закрывающих тегов разное число — значит модель не закрыла тег.
function isUnbalanced(text) {
  const opens = (text.match(/<\s*search\s*>/gi) || []).length;
  const closes = (text.match(/<\s*\/\s*search\s*>/gi) || []).length;
  return opens !== closes;
}

// Любой одиночный служебный тег поиска — открывающий или закрывающий.
// Нужен, чтобы «хвосты» (вложенные теги, незакрытый тег) не утекали юзеру.
function anySearchTagPattern() {
  return /<\s*\/?\s*search\s*>/gi;
}

// Убирает ЛЮБЫЕ служебные теги поиска, включая незакрытые и вложенные.
// Это последняя линия защиты: даже если модель нарушила формат, тег
// не должен дойти до пользователя.
export function removeAllSearchTags(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return text.replace(anySearchTagPattern(), '').trim();
}

// Режем ответ по разделителю, куски триммим, пустые выбрасываем.
export function splitReplies(text, separator) {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }
  return text
    .split(separator)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0);
}

// Убираем теги <search>...</search> вместе с содержимым, а затем и хвосты
// незакрытых/вложенных тегов.
export function stripSearchTags(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return removeAllSearchTags(text.replace(searchTagPattern(), ''));
}

// Есть ли хоть один тег <search>...</search>.
export function hasSearchTag(text) {
  if (typeof text !== 'string') {
    return false;
  }
  return searchTagPattern().test(text);
}

// Достаём первый тег поиска, остаток текста и признак "только тег".
export function extractSearchTag(text, opts) {
  const source = typeof text === 'string' ? text : '';
  const matches = [...source.matchAll(searchTagPattern())];
  const hasLimit = opts && typeof opts.maxQueryChars === 'number';

  function limit(query) {
    return hasLimit && opts.maxQueryChars >= 0 ? query.slice(0, opts.maxQueryChars) : query;
  }

  // Битый формат: незакрытый тег или вложенные теги. Регулярка не умеет
  // вложенность, поэтому вместо угадывания считаем ВСЁ после первого
  // открывающего тега запросом, а текст до него — репликой для юзера.
  // Так служебные теги не утекают ни в ответ, ни в поисковый запрос.
  const firstOpen = source.search(/<\s*search\s*>/i);
  const foreignTags = matches.length === 0 || /<\s*\/?\s*search/i.test(matches[0][1]);
  if (firstOpen >= 0 && (foreignTags || isUnbalanced(source))) {
    const query = removeAllSearchTags(source.slice(firstOpen)).trim();
    const rest = removeAllSearchTags(source.slice(0, firstOpen));
    return { query: limit(query), rest, only: rest.length === 0 };
  }

  if (matches.length === 0) {
    // Одиночный закрывающий тег (модель ошиблась) не должен уходить юзеру.
    return { query: null, rest: removeAllSearchTags(source), only: false };
  }

  const query = matches[0][1].trim();
  const rest = removeAllSearchTags(source.replace(searchTagPattern(), ''));
  // Значимого текста не осталось — модель вернула только тег.
  const only = rest.length === 0;

  return { query: limit(query), rest, only };
}

// Разбираем команду вида /name args... с ограничением числа аргументов.
export function parseCommand(text, opts) {
  const source = typeof text === 'string' ? text : '';
  const tokens = source.trim().split(/\s+/);
  const head = tokens[0];

  if (head.length === 0 || head.charAt(0) !== '/') {
    return { isCommand: false, name: '', args: [], raw: source };
  }

  // Имя без ведущего слэша, без упоминания бота, в нижнем регистре.
  let nameToken = head.slice(1);
  const atPos = nameToken.indexOf('@');
  if (atPos >= 0) {
    nameToken = nameToken.slice(0, atPos);
  }

  let args = tokens.slice(1);
  if (opts && typeof opts.maxArgs === 'number') {
    args = args.slice(0, opts.maxArgs);
  }

  return {
    isCommand: true,
    name: nameToken.toLowerCase(),
    args,
    raw: source.trim(),
  };
}
