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

// --- тег реакции <react>🔥</react> ---

function reactTagPattern() {
  return /<\s*react\s*>([\s\S]*?)<\s*\/\s*react\s*>/gi;
}

function anyReactTagPattern() {
  return /<\s*\/?\s*react\s*>/gi;
}

// Убирает служебные теги реакции, включая незакрытые: юзеру они не нужны.
// Незакрытый тег тянет за собой содержимое до конца ответа: эмодзи реакции
// не должно остаться в тексте как «🔥».
export function removeAllReactTags(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return text
    .replace(reactTagPattern(), '')
    .replace(/<\s*react\s*>[\s\S]*$/i, '')
    .replace(anyReactTagPattern(), '')
    .trim();
}

// Достаём первую реакцию и остаток текста.
// emoji: эмодзи или null. rest: текст для отправки. only: кроме реакции ничего
// (тогда бот молчит и только ставит реакцию).
// maxLength приходит из config.tuning.react: в core нет чисел.
export function extractReactTag(text, maxLength) {
  const source = typeof text === 'string' ? text : '';
  const matches = [...source.matchAll(reactTagPattern())];
  const rest = removeAllReactTags(source.replace(reactTagPattern(), '')).trim();
  if (matches.length === 0) {
    return { emoji: null, rest, only: false };
  }
  let emoji = matches[0][1].trim();
  if (typeof maxLength === 'number' && maxLength > 0) {
    emoji = emoji.slice(0, maxLength);
  }
  return { emoji: emoji.length > 0 ? emoji : null, rest, only: rest.length === 0 };
}

// Разбираем команду вида /name args... с ограничением числа аргументов.
// --- тег факта <fact>человек любит кофе</fact> ---

function factTagPattern() {
  return /<\s*fact\s*>([\s\S]*?)<\s*\/\s*fact\s*>/gi;
}

// Убирает теги факта, включая незакрытые: юзеру они не нужны.
export function stripFactTags(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return text.replace(anyFactTagPattern(), '').trim();
}

function anyFactTagPattern() {
  return /<\s*\/?\s*fact\s*>/gi;
}

// Все факты из ответа (обычно один) и остаток текста для юзера.
// Содержимое парных тегов уходит только в факты, а не в ответ.
export function extractFactTags(text) {
  const source = typeof text === 'string' ? text : '';
  const facts = [];
  for (const match of source.matchAll(factTagPattern())) {
    const fact = match[1].trim();
    if (fact.length > 0) {
      facts.push(fact);
    }
  }
  const rest = stripFactTags(source.replace(factTagPattern(), ''))
    .replace(/[ \t]+/g, ' ')
    .trim();
  return { facts, rest };
}

// --- «живая» опечатка ---

// Переставляет две соседние буквы в случайном месте длинного текста.
// random01 — из pipeline (в core нет Math.random). Возвращает текст с
// опечаткой либо null, если переставлять нечего (мало букв).
export function makeTypo(text, random01, opts) {
  const source = typeof text === 'string' ? text : '';
  const windowStart = Math.floor(random01 * opts.swapWindow);
  // Ищем две подряд идущие буквы (пробелы и знаки не трогаем).
  const letter = /\p{L}/u;
  const letters = [];
  for (let i = 0; i < source.length; i += 1) {
    // Пара букв подряд: i и следующий за ним символ (undefined — не буква).
    if (letter.test(source[i]) && letter.test(source[i + 1])) {
      letters.push(i);
    }
  }
  if (letters.length === 0) {
    return null;
  }
  // Берём позицию в пределах окна от начала, чтобы опечатка была в начале
  // текста: её увидят, а не «где-то в конце».
  let candidate = letters[0];
  for (const index of letters) {
    if (index <= windowStart) {
      candidate = index;
    }
  }
  // Переставляем пару: длина пары вычисляется, а не пишется числом.
  const pair = [source[candidate], source[candidate + 1]];
  const pairLength = pair.length;
  const before = source.slice(0, candidate);
  const after = source.slice(candidate + pairLength);
  return before + pair[1] + pair[0] + after;
}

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
