// Telegram API поверх встроенного fetch. Токен — только из окружения,
// в логи не попадает: тексты ошибок прогоняются через redact.
import { tuning } from '../../config/config.js';
import { redact } from '../../core/redact.js';
import { encodeBase64 } from './base64.js';

const API_BASE = 'https://api.telegram.org';

const MIME_BY_EXT = {
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  tgs: 'application/x-tgsticker',
};

function guessMime(filePath) {
  const dot = String(filePath).lastIndexOf('.');
  const ext = dot < 0 ? '' : String(filePath).slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] === undefined ? 'application/octet-stream' : MIME_BY_EXT[ext];
}

// Читает тело потоком и обрывает чтение, как только превышен лимит.
// Возвращает Uint8Array или null, если файл больше maxBytes.
async function readLimited(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    // Нет потокового тела (фейковый ответ в тестах) — читаем целиком, но проверяем размер.
    const all = new Uint8Array(await response.arrayBuffer());
    return all.length > maxBytes ? null : all;
  }
  const reader = response.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.length;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch (err) {
        // Отмена потока — не повод падать.
      }
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function createApi({ fetch, token }) {
  async function call(method, payload) {
    let response;
    try {
      response = await fetch(API_BASE + '/bot' + token + '/' + method, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(tuning.media.downloadTimeoutMs),
      });
    } catch (err) {
      return { ok: false, error: { status: 0, description: redact(String(err.message || err)) } };
    }
    let data;
    try {
      data = await response.json();
    } catch (err) {
      return { ok: false, error: { status: response.status, description: 'ответ не json' } };
    }
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        error: {
          status: response.status,
          description: data.description === undefined ? 'unknown' : redact(String(data.description)),
        },
      };
    }
    return { ok: true, result: data.result };
  }

  return {
    async sendMessage(chatId, text, opts) {
      const payload = { chat_id: chatId, text };
      if (opts && opts.parseMode) {
        payload.parse_mode = opts.parseMode;
      }
      const result = await call('sendMessage', payload);
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      const messageId = result.result && result.result.message_id !== undefined
        ? result.result.message_id
        : null;
      return { ok: true, messageId };
    },

    async sendChatAction(chatId, action) {
      const result = await call('sendChatAction', { chat_id: chatId, action });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    },

    // Реакция на сообщение вместо ответа. Эмодзи может быть пустым: так
    // Telegram снимает реакцию.
    async setMessageReaction(chatId, messageId, emoji) {
      const reaction = emoji.length === 0 ? [] : [{ type: 'emoji', emoji }];
      const result = await call('setMessageReaction', {
        chat_id: chatId,
        message_id: messageId,
        reaction,
      });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    },

    // Правка уже отправленного сообщения (для «опечатки» и добивки).
    async editMessageText(chatId, messageId, text, opts) {
      const payload = { chat_id: chatId, message_id: messageId, text };
      if (opts && opts.parseMode) {
        payload.parse_mode = opts.parseMode;
      }
      const result = await call('editMessageText', payload);
      if (result.ok) {
        return { ok: true };
      }
      // «message is not modified» — не ошибка: текст уже такой.
      if (result.error && String(result.error.description).includes('not modified')) {
        return { ok: true, unchanged: true };
      }
      return { ok: false, error: result.error };
    },

    // Скачивание файла: до maxBytes, отдаём и байты, и base64.
    async getFileContent(fileId, opts) {
      const meta = await call('getFile', { file_id: fileId });
      if (!meta.ok) {
        return { ok: false, error: meta.error };
      }
      const filePath = meta.result.file_path;
      const declaredSize = Number(meta.result.file_size);
      if (Number.isFinite(declaredSize) && declaredSize > opts.maxBytes) {
        return { ok: false, error: { status: 413, description: 'файл больше лимита' } };
      }

      let response;
      try {
        response = await fetch(API_BASE + '/file/bot' + token + '/' + filePath, {
          signal: AbortSignal.timeout(tuning.media.downloadTimeoutMs),
        });
      } catch (err) {
        return { ok: false, error: { status: 0, description: redact(String(err.message || err)) } };
      }
      if (!response.ok) {
        return { ok: false, error: { status: response.status, description: 'файл не скачался' } };
      }

      // Читаем ПОТОКОМ и считаем байты: без file_size или с заниженным
      // размером arrayBuffer() втянул бы в память всё тело целиком.
      let bytes;
      try {
        bytes = await readLimited(response, opts.maxBytes);
      } catch (err) {
        // Ошибка чтения тела — тоже контракт { ok: false }, а не исключение.
        return { ok: false, error: { status: 0, description: redact(String(err.message || err)) } };
      }
      if (bytes === null) {
        return { ok: false, error: { status: 413, description: 'файл больше лимита' } };
      }
      return {
        ok: true,
        bytes,
        base64: encodeBase64(bytes),
        mime: guessMime(filePath),
      };
    },
  };
}
