// Валидация конфига при старте: понятный список проблем вместо трейсбека
// и молчаливого «отката на профиль по умолчанию».
// Чистый модуль: принимает объект конфига, ничего не импортирует из него.

const CHANCES = [
  'typo.chance',
  'mood.chance',
  'initiative.hotChance',
  'initiative.nightChance',
  'initiative.base',
  'initiative.perHour',
  'initiative.minChance',
  'initiative.maxChance',
  'initiative.ignorePenalty',
  'initiative.repeatTypePenalty',
];

const LIMITS = [
  'bind.codeBytes',
  'bind.maxAttempts',
  'glue.maxMessages',
  'glue.maxChars',
  'reply.maxChunkChars',
  'reply.typingRefreshMs',
  'search.num',
  'search.topN',
  'search.snippetMaxChars',
  'search.totalMaxChars',
  'search.queryMaxChars',
  'search.dailyLimit',
  'search.networkRetries',
  'initiative.dailyLimit',
  'initiative.historyLimit',
  'initiative.maxHistory',
  'initiative.tickIntervalMinutes',
  'initiative.minGapMs',
  'initiative.staleTopicMs',
  'budget.llmCallsPerDay',
  'memory.maxMessages',
  'memory.keepRecent',
  'memory.summaryMaxChars',
  'memory.contextMessages',
  'llm.maxConcurrent',
  'llm.maxAttempts',
  'llm.breakerThreshold',
  'media.voiceMaxBytes',
  'media.photoMaxBytes',
  'media.thumbMaxBytes',
  'media.videoMaxBytes',
  'media.documentMaxBytes',
  'media.documentMaxChars',
  'media.transcriptMaxChars',
  'logs.maxLen',
  'logs.keyMinLen',
  'tgcloud.kvMaxBytes',
  'tgcloud.kvKeyMaxLen',
  'polling.limit',
  'backup.keep',
  'link.timeoutMs',
  'link.maxBytes',
  'link.maxLinks',
  'link.maxTitleChars',
  'mood.maxChars',
  'mood.moodTtlMs',
  'react.maxLength',
  'typo.minChars',
  'typo.editDelayMs',
  'typo.swapWindow',
  'polling.timeoutSec',
];

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function readPath(root, path) {
  let node = root;
  for (const part of path.split('.')) {
    if (node === null || typeof node !== 'object') {
      return undefined;
    }
    node = node[part];
  }
  return node;
}

function isText(value) {
  return typeof value === 'string' && value.length > 0;
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Обязательные секции конфига: без них код упадёт невнятным TypeError.
const REQUIRED_SECTIONS = ['tuning', 'providers', 'personas', 'search', 'texts', 'paths', 'tasks'];

// Обязательные вложенные секции tuning.
const REQUIRED_TUNING = [
  'time',
  'tech',
  'bind',
  'glue',
  'reply',
  'search',
  'initiative',
  'warmth',
  'budget',
  'memory',
  'llm',
  'media',
  'logs',
  'tgcloud',
  'polling',
];

// Возвращает список проблем (пустой список = конфиг в порядке).
export function validateConfig(config) {
  const problems = [];

  if (!isObject(config)) {
    return ['конфиг: ожидался объект'];
  }

  // --- сначала целостность структуры
  for (const section of REQUIRED_SECTIONS) {
    if (!isObject(config[section])) {
      problems.push('секция ' + section + ' отсутствует в конфиге');
    }
  }
  if (!isText(config.timeZone)) {
    problems.push('секция timeZone отсутствует в конфиге');
  }
  if (isObject(config.tuning)) {
    for (const name of REQUIRED_TUNING) {
      if (!isObject(config.tuning[name])) {
        problems.push('секция tuning.' + name + ' отсутствует в конфиге');
      }
    }
  }
  if (isObject(config.providers) && !isObject(config.providers.profiles)) {
    problems.push('секция providers.profiles отсутствует в конфиге');
  }

  // Дальше идём только если структура цела: иначе получим лавину вторичных
  // ошибок поверх «секции нет».
  if (problems.length > 0) {
    return problems;
  }

  const T = config.tuning;
  const profiles = config.providers.profiles;

  // --- профили LLM
  const defaultName = config.providers.default;
  if (!isText(defaultName) || !profiles[defaultName]) {
    problems.push('providers.default: профиль «' + defaultName + '» не найден в providers.profiles');
  }
  for (const name of Object.keys(profiles)) {
    const profile = profiles[name];
    const where = 'providers.profiles.' + name;
    if (!isText(profile.base_url)) {
      problems.push(where + '.base_url: не задано');
    }
    if (!isText(profile.api_key_env)) {
      problems.push(where + '.api_key_env: не задано');
    }
    if (!isText(profile.model)) {
      problems.push(where + '.model: не задано');
    }
    if (!isNumber(profile.timeout) || profile.timeout <= 0) {
      problems.push(where + '.timeout: должно быть больше 0, сейчас ' + profile.timeout);
    }
    if (!isNumber(profile.max_tokens) || profile.max_tokens <= 0) {
      problems.push(where + '.max_tokens: должно быть больше 0, сейчас ' + profile.max_tokens);
    }
    if (!isNumber(profile.temperature)) {
      problems.push(where + '.temperature: должно быть числом, сейчас ' + profile.temperature);
    }
    if (!isNumber(profile.retries) || profile.retries < 0) {
      problems.push(where + '.retries: должно быть 0 или больше, сейчас ' + profile.retries);
    }
    if (profile.audio === true && !isText(profile.audio_model)) {
      problems.push(where + '.audio_model: нужно, если audio = true');
    }
  }

  // --- персоны
  for (const name of Object.keys(config.personas.seed)) {
    const persona = config.personas.seed[name];
    if (isText(persona.model_profile) && !profiles[persona.model_profile]) {
      problems.push(
        'personas.seed.' + name + '.model_profile: профиль «' + persona.model_profile + '» не найден',
      );
    }
  }
  if (!isText(config.personas.default)) {
    problems.push('personas.default: не задано');
  }
  if (Object.keys(config.personas.seed).length === 0) {
    problems.push('personas.seed: нужна хотя бы одна персона');
  }

  // --- ночное окно
  const nightStart = T.initiative.nightStartHour;
  const nightEnd = T.initiative.nightEndHour;
  if (!isNumber(nightStart) || !isNumber(nightEnd) || !(nightStart < nightEnd)) {
    problems.push(
      'tuning.initiative.nightStartHour (' + nightStart + ') должен быть меньше nightEndHour (' + nightEnd + ')',
    );
  }

  // --- шансы
  for (const path of CHANCES) {
    const value = readPath(T, path);
    if (!isNumber(value) || value < 0 || value > 1) {
      problems.push('tuning.' + path + ': шанс должен быть в диапазоне 0..1, сейчас ' + value);
    }
  }

  // --- лимиты
  for (const path of LIMITS) {
    const value = readPath(T, path);
    if (!isNumber(value) || value <= 0) {
      problems.push('tuning.' + path + ': должно быть больше 0, сейчас ' + value);
    }
  }

  // --- связки, которые ломают поведение молча
  if (T.initiative.minChance > T.initiative.maxChance) {
    problems.push('tuning.initiative.minChance больше maxChance');
  }
  if (!(T.initiative.hotWindowStartMs < T.initiative.hotWindowEndMs)) {
    problems.push('tuning.initiative.hotWindowStartMs должен быть меньше hotWindowEndMs');
  }
  if (T.initiative.hotWindowEndMs > T.initiative.boredomStartMs) {
    problems.push('tuning.initiative.hotWindowEndMs не должен заходить за boredomStartMs');
  }
  if (T.initiative.warmupMinMs > T.initiative.warmupMaxMs) {
    problems.push('tuning.initiative.warmupMinMs больше warmupMaxMs');
  }
  if (!(T.warmth.min < T.warmth.max)) {
    problems.push('tuning.warmth.min должен быть меньше warmth.max');
  }
  if (!(T.warmth.coldThreshold < T.warmth.warmThreshold)) {
    problems.push('tuning.warmth.coldThreshold должен быть меньше warmThreshold');
  }
  if (T.memory.keepRecent > T.memory.maxMessages) {
    problems.push('tuning.memory.keepRecent больше maxMessages');
  }
  for (const day of WEEKDAYS) {
    const coef = isObject(T.initiative.weekdayCoef) ? T.initiative.weekdayCoef[day] : undefined;
    if (!isNumber(coef) || coef <= 0) {
      problems.push('tuning.initiative.weekdayCoef.' + day + ': должен быть положительным числом, сейчас ' + coef);
    }
  }

  // --- прочее
  if (!config.initiativeTypes.includes('insomnia')) {
    problems.push('initiativeTypes: нужен тип insomnia для ночных сообщений');
  }
  if (config.initiativeTypes.filter((type) => type !== 'insomnia').length === 0) {
    problems.push('initiativeTypes: нужен хотя бы один дневной тип');
  }
  if (!isText(config.search.url)) {
    problems.push('search.url: не задано');
  }
  if (!isText(config.search.apiKeyEnv)) {
    problems.push('search.apiKeyEnv: не задано');
  }
  if (!isText(config.timeZone)) {
    problems.push('timeZone: не задан');
  }
  for (const key of Object.keys(config.tasks)) {
    if (!isText(config.tasks[key])) {
      problems.push('tasks.' + key + ': не задано');
    }
  }

  return problems;
}

// Падает с понятным сообщением, если конфиг некорректен.
export function assertConfig(config) {
  const problems = validateConfig(config);
  if (problems.length > 0) {
    const error = new Error('Некорректный конфиг:\n' + problems.map((problem) => '  - ' + problem).join('\n'));
    error.name = 'ConfigError';
    error.problems = problems;
    throw error;
  }
}
