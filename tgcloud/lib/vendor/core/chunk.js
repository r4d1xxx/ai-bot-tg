// Нарезка текста на куски и безопасная отправка в Telegram.
// Чистый модуль: без импортов, все числа — аргументы.

// Не разрывать surrogate pair: эмодзи и прочие знаки вне BMP занимают
// две UTF-16 единицы, и разрез между ними даёт битую строку, которая
// не отправляется или превращается в «кракозябры».
function safeCut(text, start, maxChars) {
  let end = Math.min(text.length, start + maxChars);
  if (end < text.length && end > start) {
    const code = text.charCodeAt(end - 1);
    // Старший суррогат в конце куска — отступаем на один символ.
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  // Кусок не должен стать пустым (maxChars = 1 и суррогат в начале).
  if (end <= start) {
    end = Math.min(text.length, start + maxChars + 1);
  }
  return end;
}

// Нарезка: сначала абзацы, потом строки, потом жёстко по лимиту.
export function chunkText(text, maxChars) {
  if (typeof text !== 'string') return [];
  const src = text.trim();
  if (src.length === 0) return [];
  if (maxChars < 1) return [];

  // Единицы текста: кусок и разделитель, которым он приклеивается к предыдущему.
  const units = [];
  for (const para of src.split(/\n\s*\n/)) {
    const block = para.trim();
    if (block.length === 0) continue;

    if (block.length <= maxChars) {
      units.push({ text: block, sep: '\n\n' });
      continue;
    }

    // Абзац не влезает — режем по одиночным переводам строк.
    const lines = block.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    for (let j = 0; j < lines.length; j += 1) {
      const line = lines[j];
      // Первая единица абзаца отделяется пустой строкой, остальные — переводом.
      const lineSep = j === 0 ? '\n\n' : '\n';

      if (line.length <= maxChars) {
        units.push({ text: line, sep: lineSep });
        continue;
      }

      // Строка всё ещё длинна — жёстко по maxChars, но не разрывая эмодзи.
      let i = 0;
      let first = true;
      while (i < line.length) {
        const end = safeCut(line, i, maxChars);
        units.push({ text: line.slice(i, end), sep: first ? lineSep : '' });
        first = false;
        i = end;
      }
    }
  }

  // Жадно склеиваем соседние единицы, пока влезаем в лимит.
  const chunks = [];
  let current = null;
  for (const unit of units) {
    if (current === null) {
      current = unit.text;
      continue;
    }
    const merged = current + unit.sep + unit.text;
    if (merged.length <= maxChars) {
      current = merged;
    } else {
      chunks.push(current);
      current = unit.text;
    }
  }
  if (current !== null) chunks.push(current);
  return chunks;
}

// Пауза «печатает…»: база + по символу, потолок и случайный довесок.
// Потолок maxMs — это ЖЁСТКИЙ предел: джиттер входит внутрь него, иначе
// пауза вылезала за «1–3 с» из ТЗ (было до 3.3 с).
export function typingDelayMs(charCount, random01, opts) {
  const { baseMs, msPerChar, maxMs, jitterMs } = opts;
  const base = Math.min(maxMs - jitterMs, baseMs + charCount * msPerChar);
  const jitter = Math.floor(random01 * jitterMs);
  return Math.max(0, Math.floor(base + jitter));
}

// Экранирование HTML: сначала &, чтобы не экранировать дважды.
export function htmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Экранируем и превращаем **жирный** в <b>.
export function toHtml(text) {
  return htmlEscape(text).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
}

// Текст ошибки адаптера приводим к строке.
function errorText(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return String(error.description || error.message || error);
}

// Похоже ли на ошибку разметки. Текст может лежать в description,
// в message (так отдают некоторые адаптеры) или быть самой строкой.
function isParseError(error) {
  const desc = String(
    (error && (error.description || error.message)) || (typeof error === 'string' ? error : ''),
  ).toLowerCase();
  return desc.includes('parse') || desc.includes('entity') || desc.includes("can't parse");
}

// Результат обычной (plain) отправки.
function plainResult(res) {
  if (res && res.ok === true) {
    return { ok: true, usedParseMode: null, error: null };
  }
  return { ok: false, usedParseMode: null, error: errorText(res && res.error) };
}

// Отправляет текст и возвращает id сообщения (или null): id нужен, чтобы
// потом отредактировать своё же сообщение («опечатка», добивка).
// Форма результата прежняя, id отдаётся отдельно, а не добавляется в неё.
export async function sendChunkForId(api, chatId, text, parseMode) {
  try {
    const res = parseMode === null || parseMode === undefined || parseMode === ''
      ? await api.sendMessage(chatId, text, {})
      : await api.sendMessage(chatId, toHtml(text), { parseMode });
    if (res && res.ok === true) {
      return { messageId: res.messageId === undefined ? null : res.messageId };
    }
  } catch (err) {
    return { messageId: null };
  }
  return { messageId: null };
}

// Отправка с разметкой и откатом на plain при ошибке разметки.
// Ошибка разметки может прийти двумя путями: структурированным ответом
// { ok: false, error } и исключением (так ведёт себя часть адаптеров).
// Оба пути должны давать fallback, иначе юзер не получит ничего.
export async function sendChunkWithFallback(api, chatId, text, parseMode) {
  if (parseMode === null || parseMode === undefined || parseMode === '') {
    try {
      return plainResult(await api.sendMessage(chatId, text, {}));
    } catch (err) {
      return { ok: false, usedParseMode: null, error: String((err && err.message) || err) };
    }
  }

  let res = null;
  let thrown = null;
  try {
    res = await api.sendMessage(chatId, toHtml(text), { parseMode });
  } catch (err) {
    thrown = err;
  }

  if (res !== null && res.ok === true) {
    return { ok: true, usedParseMode: parseMode, error: null };
  }

  const parseLike =
    thrown !== null
      ? isParseError({ description: String((thrown && thrown.message) || thrown) })
      : isParseError(res && res.error);

  if (parseLike) {
    // Разметка не понравилась — шлём как есть.
    try {
      return plainResult(await api.sendMessage(chatId, text, {}));
    } catch (err) {
      return { ok: false, usedParseMode: null, error: String((err && err.message) || err) };
    }
  }

  if (thrown !== null) {
    return { ok: false, usedParseMode: parseMode, error: String((thrown && thrown.message) || thrown) };
  }
  return { ok: false, usedParseMode: parseMode, error: errorText(res && res.error) };
}
