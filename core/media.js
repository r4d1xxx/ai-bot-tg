// B7 — голос: расшифровка через /v1/audio/transcriptions.
// multipart собираем вручную (без FormData/Blob — они есть не везде).
import { tuning } from '../config/config.js';
import { concatBytes, utf8Bytes } from './bytes.js';
import { redactError } from './redact.js';
import { timeoutSignal } from './llm.js';

// Mime, которые можно прочитать как текст. Список, а не регулярка: так
// видно, что именно поддерживается, и легко дописать своё.
const TEXT_MIMES = [
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-yaml',
  'application/yaml',
  'application/x-ndjson',
];

// Читаем ли этот тип как текст: text/* или известный текстовый application/*.
export function isTextMime(mime) {
  if (typeof mime !== 'string' || mime.length === 0) {
    return false;
  }
  const base = mime.split(';')[0].trim().toLowerCase();
  if (base.startsWith('text/')) {
    return true;
  }
  return TEXT_MIMES.includes(base);
}

// fields: { имя: значение }, files: [{ name, filename, mime, bytes }]
export function buildMultipart(fields, files, boundary) {
  const parts = [];
  for (const name of Object.keys(fields)) {
    parts.push(
      utf8Bytes(
        '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + fields[name] + '\r\n',
      ),
    );
  }
  for (const file of files) {
    parts.push(
      utf8Bytes(
        '--' +
          boundary +
          '\r\nContent-Disposition: form-data; name="' +
          file.name +
          '"; filename="' +
          file.filename +
          '"\r\nContent-Type: ' +
          file.mime +
          '\r\n\r\n',
      ),
    );
    parts.push(file.bytes);
    parts.push(utf8Bytes('\r\n'));
  }
  parts.push(utf8Bytes('--' + boundary + '--\r\n'));
  return concatBytes(parts);
}

// Одна попытка расшифровки. Возвращает { ok: true, text } либо { ok: false, kind, message }.
export async function transcribeAudio(input) {
  const { fetch, getSecret, profile, bytes, mime, filename, boundary } = input;

  if (!profile.audio) {
    return { ok: false, kind: 'disabled', message: 'профиль без аудио' };
  }
  const key = getSecret(profile.api_key_env);
  if (!key) {
    return { ok: false, kind: 'no_key', message: 'нет ключа ' + profile.api_key_env };
  }

  const url = profile.base_url.replace(/\/+$/, '') + '/audio/transcriptions';
  const body = buildMultipart(
    { model: profile.audio_model },
    [
      {
        name: 'file',
        filename: filename === undefined ? 'voice.ogg' : filename,
        mime: mime === undefined || mime === null ? 'audio/ogg' : mime,
        bytes,
      },
    ],
    boundary,
  );

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
      },
      body,
      signal: timeoutSignal(profile.timeout),
    });
  } catch (err) {
    return { ok: false, kind: 'network', message: redactError(err) };
  }

  if (!response.ok) {
    return { ok: false, kind: 'http', status: response.status, message: 'stt http ' + response.status };
  }

  let data;
  try {
    data = await response.json();
  } catch (err) {
    return { ok: false, kind: 'parse', message: redactError(err) };
  }

  const text = data && typeof data.text === 'string' ? data.text.trim() : '';
  if (text.length === 0) {
    return { ok: false, kind: 'empty', message: 'пустая расшифровка' };
  }
  return { ok: true, text: text.slice(0, tuning.media.transcriptMaxChars) };
}
