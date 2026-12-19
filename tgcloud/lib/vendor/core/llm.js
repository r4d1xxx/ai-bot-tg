// Провайдер LLM (OpenAI-совместимый): один HTTP-запрос, явный таймаут,
// circuit breaker в kv, глобальный лимит параллельных запросов.
// Сон здесь недопустим (на tgcloud нет таймеров): повтор с backoff
// планируется задачей 'llm-retry' на стороне конвейера.
import { tuning } from '../config/config.js';
import { redactError } from './redact.js';

// Явный таймаут через AbortSignal (у fetch нет дефолтного таймаута).
export function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

// Глобальный лимит параллельных запросов (в пределах одного процесса).
export function createLimiter(maxConcurrent) {
  let active = 0;
  const queue = [];
  return async function run(task) {
    if (active >= maxConcurrent) {
      await new Promise((resolve) => {
        queue.push(resolve);
      });
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next) {
        next();
      }
    }
  };
}

// Задержка перед повтором: backoff + jitter.
export function backoffDelayMs(attempt, random01) {
  const L = tuning.llm;
  return L.backoffBaseMs * attempt + Math.floor(random01 * L.backoffJitterMs);
}

function breakerKey(profileName) {
  return 'cb:' + profileName;
}

// Разомкнута ли цепь (было много ошибок подряд и кулдаун ещё не прошёл).
export async function breakerAllows(kv, profileName, now) {
  const state = await kv.get(breakerKey(profileName));
  if (!state || typeof state !== 'object' || typeof state.openedAt !== 'number') {
    return true;
  }
  return now - state.openedAt >= tuning.llm.breakerCooldownMs;
}

export async function breakerRecord(kv, profileName, now, ok) {
  const state = await kv.get(breakerKey(profileName));
  const previous = state && typeof state === 'object' && typeof state.failures === 'number' ? state.failures : 0;
  const failures = ok ? 0 : previous + 1;
  await kv.set(
    breakerKey(profileName),
    {
      failures,
      openedAt: failures >= tuning.llm.breakerThreshold ? now : null,
    },
    { ttlMs: tuning.llm.breakerCooldownMs },
  );
}

// Некоторые OpenAI-совместимые прокси отклоняют роль system.
// Тогда склеиваем системный промпт с первым пользовательским сообщением.
export function messagesForProfile(messages, profile) {
  if (profile.system_role !== false) {
    return messages;
  }
  const systemParts = [];
  const rest = [];
  for (const message of messages) {
    if (message.role === 'system') {
      systemParts.push(typeof message.content === 'string' ? message.content : '');
    } else {
      rest.push(message);
    }
  }
  if (systemParts.length === 0) {
    return messages;
  }
  const prefix = systemParts.join('\n');
  const merged = [];
  let placed = false;
  for (const message of rest) {
    if (!placed && message.role === 'user' && typeof message.content === 'string') {
      merged.push({ role: 'user', content: prefix + '\n\n' + message.content });
      placed = true;
      continue;
    }
    merged.push(message);
  }
  if (!placed) {
    merged.unshift({ role: 'user', content: prefix });
  }
  return merged;
}

// Одна попытка вызова модели. Возвращает { ok, content } либо { ok: false, kind, retryable, message }.
export async function callLlm(input) {
  const { fetch, kv, now, getSecret, profile, messages, limiter } = input;

  const key = getSecret(profile.api_key_env);
  if (!key) {
    return { ok: false, kind: 'no_key', retryable: false, message: 'нет ключа ' + profile.api_key_env };
  }
  if (!(await breakerAllows(kv, profile.name, now()))) {
    return { ok: false, kind: 'breaker', retryable: false, message: 'circuit breaker открыт' };
  }

  const url = profile.base_url.replace(/\/+$/, '') + '/chat/completions';
  const payload = {
    model: profile.model,
    messages: messagesForProfile(messages, profile),
    temperature: profile.temperature,
    max_tokens: profile.max_tokens,
    stream: false,
  };

  let response;
  try {
    response = await limiter(() =>
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + key,
        },
        body: JSON.stringify(payload),
        signal: timeoutSignal(profile.timeout),
      }),
    );
  } catch (err) {
    await breakerRecord(kv, profile.name, now(), false);
    return { ok: false, kind: 'network', retryable: true, message: redactError(err) };
  }

  const status = response.status;
  if (!response.ok) {
    await breakerRecord(kv, profile.name, now(), false);
    return {
      ok: false,
      kind: tuning.llm.authStatuses.includes(status) ? 'auth' : 'http',
      status,
      retryable: tuning.llm.retryableStatuses.includes(status),
      message: 'llm http ' + status,
    };
  }

  let raw;
  try {
    raw = await response.text();
  } catch (err) {
    await breakerRecord(kv, profile.name, now(), false);
    return { ok: false, kind: 'network', retryable: true, message: redactError(err) };
  }
  if (raw.length > tuning.llm.maxResponseBytes) {
    return { ok: false, kind: 'too_big', retryable: false, message: 'ответ модели слишком большой' };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { ok: false, kind: 'parse', retryable: true, message: redactError(err) };
  }

  const choice = data && data.choices && data.choices[0] ? data.choices[0] : null;
  const content = choice && choice.message && typeof choice.message.content === 'string' ? choice.message.content : '';
  if (content.trim().length === 0) {
    await breakerRecord(kv, profile.name, now(), false);
    return { ok: false, kind: 'empty', retryable: true, message: 'пустой ответ модели' };
  }

  await breakerRecord(kv, profile.name, now(), true);
  return { ok: true, content };
}
