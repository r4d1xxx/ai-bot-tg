// ============================================================================
// ЕДИНЫЙ КОНФИГ БОТА.
// Правило: ВСЕ числа поведения (шансы, коэффициенты, штрафы, константы warmth,
// лимиты, паузы) лежат здесь, в секции tuning. В коде (core/, adapters/, tgcloud/)
// нет ни одного «магического числа» — только чтение отсюда.
// Секретов здесь нет: только ИМЕНА переменных окружения.
// ============================================================================

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;

export const tuning = {
  // Единицы времени, чтобы в коде не писать 1000/60000.
  time: { second, minute, hour, day },

  // Технические константы (не поведение, но тоже вынесены, чтобы в коде не было чисел).
  tech: {
    hexRadix: 16,             // основание для hex-кодирования
    hexPad: 2,                // до скольких символов дополняем байт
    maxArgs: 200,             // максимум слов-аргументов команды
    personaPrefixWords: 3,    // сколько слов отрезаем в /persona set <имя> <поле> <текст>
    personaFieldIndex: 2,     // позиция имени поля в аргументах команды
    hashPrime: 16777619,      // множитель хеша FNV-1a (для коротких ключей kv)
    hashOffsetA: 2166136261,  // начальное значение хеша A
    hashOffsetB: 33554467,    // начальное значение хеша B
    hashPad: 8,               // до скольких символов дополняем хеш
    plural: {                 // правило склонения «1 час / 2 часа / 5 часов»
      hundred: 100,           // по модулю 100 считаем исключение тинейджеров
      tens: 10,               // по модулю 10 — последняя цифра
      teenFrom: 11,           // 11..14 — всегда «часов»
      teenTo: 14,
      fewFrom: 2,             // 2..4 — «часа»
      fewTo: 4,
    },
    dirMode: 0o700,           // права каталога data/ (ТЗ: только владелец)
    umask: 0o077,             // новые файлы (БД, логи) — только владелец
    busyTimeoutMs: 5 * second, // сколько SQLite ждёт освобождения блокировки
    shutdownStepTimeoutMs: 5 * second, // потолок на один шаг остановки
  },

  // S1 — привязка владельца.
  bind: {
    codeBytes: 32,            // 32 байта -> 64 hex-символа (требование: >= 32 символов)
    maxAttempts: 5,           // попыток /bind
    windowMs: 10 * minute,    // окно rate limit
    fileMode: 0o600,          // права на data/bind_code.txt
    refuseCooldownMs: 10 * minute, // «один вежливый отказ» и тишина дальше
  },

  // B1 — склейка входящих (debounce) через поколения.
  glue: {
    debounceMs: 4 * second,
    maxMessages: 30,          // максимум склеиваемых сообщений за раз
    maxChars: 12000,          // максимум символов в склеенной реплике
  },

  // B2 — нарезка ответа и «печатает…».
  reply: {
    maxChunkChars: 4096,      // лимит Telegram на одно сообщение
    typingBaseMs: 1 * second, // пауза перед куском: база
    typingMsPerChar: 200,     // + 200 мс на символ = 5 символов в секунду
    typingMaxMs: 60 * second, // потолок паузы: честные 5 симв/с до ~295 символов
    typingJitterMs: 300,      // случайный довесок, чтобы паузы не были одинаковыми
    typingRefreshMs: 4 * second, // как часто продлеваем «печатает…»: Telegram гасит индикатор за ~5 с
  },

  // B3 — веб-поиск Serper.dev.
  search: {
    num: 5,                   // сколько результатов просим у Serper
    topN: 3,                  // сколько берём в промпт
    snippetMaxChars: 220,     // обрезка одного snippet
    totalMaxChars: 2400,      // общий потолок текста выдачи для LLM
    queryMaxChars: 200,       // длина поискового запроса
    cacheTtlMs: 24 * hour,    // одинаковый запрос не чаще раза в сутки
    dailyLimit: 100,          // кредиты Serper в сутки
    timeoutMs: 10 * second,
    networkRetries: 1,        // 1 повтор на сетевые ошибки
    backoffBaseMs: 400,
    backoffJitterMs: 400,
    serverErrorStatus: 500,   // 5xx можно повторить, 4xx — нет (кредиты)
    maxResponseBytes: 2 * 1024 * 1024,
  },

  // B4 — инициатива.
  initiative: {
    hotWindowStartMs: 5 * minute,   // горячее окно: от
    hotWindowEndMs: 10 * minute,    // горячее окно: до
    hotChance: 0.25,                // шанс в горячем окне
    boredomStartMs: 30 * minute,    // с этой тишины копится скука
    base: 0.05,                     // база формулы
    perHour: 0.08,                  // +8 п.п. за час тишины (hours * 8)
    minChance: 0,
    maxChance: 0.90,                // потолок
    weekdayCoef: { mon: 0.6, tue: 0.6, wed: 0.9, thu: 0.9, fri: 1.25, sat: 1.4, sun: 1.1 },
    nightStartHour: 1,              // ночь: с 01:00
    nightEndHour: 9,                // ночь: до 09:00 (локальное время)
    nightChance: 0.01,              // «не спится»: шанс ЗА ВСЮ НОЧЬ, не за тик
    tickIntervalMinutes: 5,         // шаг cron; нужен, чтобы пересчитать шанс на тик
    ignorePenalty: 0.30,            // за каждый игнор подряд
    repeatTypePenalty: 0.40,        // за повтор типа инициативы
    dailyLimit: 3,                  // инициатив в сутки
    warmupMinMs: 2 * minute,        // разогрев: второе сообщение
    warmupMaxMs: 3 * minute,
    warmupCountsTowardLimit: true,
    minGapMs: 45 * minute,          // не чаще одной инициативы за 45 мин на чат
    staleTopicMs: 12 * hour,        // дольше этой тишины — тема считается остывшей
    historyLimit: 10,               // сколько решений показывает /initiative
    maxHistory: 200,                // сколько строк initiative_log держим на чат
    decimals: 4,                    // знаков после запятой в /initiative
  },

  // B6 — warmth (теплота отношений), 0..100.
  warmth: {
    base: 50,
    min: 0,
    max: 100,
    fastReplyMs: 2 * minute,   // ответил быстрее 2 мин
    fastDelta: 5,
    mediumReplyMs: 10 * minute, // 2..10 мин
    mediumDelta: 2,
    slowReplyMs: 60 * minute,  // 10..60 мин
    slowDelta: 0,
    verySlowDelta: -3,         // > 60 мин
    longChars: 50,             // длинное сообщение
    longDelta: 4,
    shortStreakLimit: 3,        // «<50 символов без вопроса бота» 3 раза подряд
    shortStreakDelta: -5,
    decayPeriodMs: 6 * hour,   // decay -1 за 6 ч тишины к 50
    decayStep: 1,
    warmThreshold: 70,         // выше — «пиши живо, шути, оставляй крючок»
    coldThreshold: 35,         // ниже — «ответь коротко» + инициатива запрещена
    decimals: 1,
  },

  // S5 — дневной бюджет.
  budget: {
    llmCallsPerDay: 200,
  },

  // Память и суммаризация.
  memory: {
    maxMessages: 60,           // при большем числе — суммаризуем
    keepRecent: 15,            // сколько последних оставляем как есть
    summaryMaxChars: 1500,
    contextMessages: 40,       // сколько сообщений уходит в промпт
    facts: {
      maxFacts: 40,            // сколько фактов о человеке держим
      maxChars: 200,           // длина одного факта
      inPrompt: 20,            // сколько последних уходит в промпт
    },
  },

  // Провайдер LLM (общие правила; числа конкретного профиля — в providers).
  llm: {
    maxConcurrent: 2,          // глобальный лимит параллельных запросов
    maxAttempts: 3,            // 1 попытка + 2 повтора
    backoffBaseMs: 800,
    backoffJitterMs: 600,
    retryableStatuses: [408, 429, 500, 502, 503, 504],
    authStatuses: [401, 403], // неверный ключ — повторять бессмысленно
    breakerThreshold: 4,       // подряд ошибок до размыкания
    breakerCooldownMs: 60 * second,
    maxResponseBytes: 4 * 1024 * 1024,
    maxContentChars: 8000,
  },

  // B7 — мультимодальность.
  media: {
    voiceMaxBytes: 20 * 1024 * 1024,
    photoMaxBytes: 10 * 1024 * 1024,
    thumbMaxBytes: 10 * 1024 * 1024,   // превью видео/гифок для vision
    videoMaxBytes: 20 * 1024 * 1024,   // видео целиком, если модель его понимает
    documentMaxBytes: 100 * 1024,      // текстовый файл читаем целиком до этого размера
    documentMaxChars: 20000,          // и отдаём модели не больше этого текста
    transcriptMaxChars: 4000,
    downloadTimeoutMs: 30 * second,
    boundaryPrefix: '----tgbot',
  },

  // Реакции вместо ответа (тег <react>🔥</react>).
  react: {
    maxLength: 16,            // эмодзи бывают составными: обрезаем с запасом
    chanceHint: true,         // подсказывать модели, что можно просто отреагировать
  },

  // Опечатка с правкой: редко, на длинном тексте, только в живости ради.
  typo: {
    chance: 0.05,             // шанс на одно сообщение
    minChars: 200,            // короче не трогаем
    editDelayMs: 1500,        // через сколько «исправить»
    swapWindow: 60,           // в каком диапазоне искать буквы для перестановки
    extraWordChance: 0.5,     // половина опечаток — добивка словом, а не перестановка
    extraWords: ['ахах', 'ну', 'вот', 'кстати', 'ой'],
  },

  // «Вайб» дня: одно короткое настроение на день, чтобы инициативы были
  // разнообразнее без правки персоны.
  mood: {
    chance: 0.7,              // шанс, что день вообще с настроением
    maxChars: 120,
    moodTtlMs: 24 * hour,      // старая запись сама истекает
  },

  // Чтение ссылок: если в тексте есть URL, подтягиваем <title> страницы.
  link: {
    timeoutMs: 8 * second,
    maxBytes: 256 * 1024,     // больше заголовка нам не нужно, а тело читать вредно
    maxLinks: 3,             // сколько ссылок из одного сообщения смотрим
    maxTitleChars: 200,
    titlePrefix: 'ссылка {url}: ',
    unavailable: '(страница не открылась)',
  },

  // Резервные копии базы (tools/backup.js).
  backup: {
    keep: 7,                 // сколько последних копий держим
  },

  // Наблюдаемость / логи.
  logs: {
    maxLen: 2000,              // обрезка строки лога
    keyMinLen: 32,             // «слово» такой длины из букв/цифр считаем похожим на ключ
  },

  // Ограничения платформы tgcloud (чтобы не нарушить их случайно).
  tgcloud: {
    kvKeyMaxLen: 128,          // ключ kv на платформе: 1..128 символов
    kvMaxBytes: 64 * 1024,
    cacheMaxTtlMs: 30 * day,
    taskMaxDelayMs: 24 * hour,
  },

  // Telegram long polling (только локальный адаптер).
  polling: {
    timeoutSec: 30,
    pollSlackSec: 10,         // запас к таймауту long polling
    limit: 100,
    errorPauseMs: 2 * second,
    emptyPauseMs: 0.2 * second, // пауза на пустой ответ: иначе busy loop и голод таймеров
    updateFailPauseMs: 1 * second, // пауза после сбоя обработки апдейта: та же причина
    maxBackoffMs: 30 * second,
    backoffFactor: 2,
  },
};

// Профили LLM. Ключи лежат в переменных окружения, здесь — только имена.
export const providers = {
  default: 'main',
  profiles: {
    main: {
      name: 'main',
      base_url: 'https://api.openai.com/v1',
      api_key_env: 'LLM_API_KEY',
      model: 'gpt-4o-mini',
      temperature: 0.8,
      max_tokens: 600,
      timeout: 45000,
      retries: 2,
      vision: true,
      video: false,   // модель понимает видео целиком (video_url)? обычно нет
      audio: true,
      audio_model: 'whisper-1',
      // Некоторые прокси не принимают роль system. false = склеить промпт
      // с первым сообщением пользователя.
      system_role: true,
    },
    fast: {
      name: 'fast',
      base_url: 'https://api.openai.com/v1',
      api_key_env: 'LLM_API_KEY',
      model: 'gpt-4o-mini',
      temperature: 0.6,
      max_tokens: 300,
      timeout: 30000,
      retries: 1,
      vision: false,
      video: false,
      audio: false,
    },
  },
};

// Поиск: URL и имя переменной с ключом. Числа — в tuning.search.
export const search = {
  url: 'https://google.serper.dev/search',
  apiKeyEnv: 'SERPER_API_KEY',
  gl: 'ru',
  hl: 'ru',
};

// Локальный пояс для пересчёта UTC -> локальное время (IANA).
export const timeZone = 'Europe/Moscow';

// Имена задач (совпадают с именами файлов в tgcloud/tasks/).
export const tasks = {
  flush: 'flush',
  llmRetry: 'llm-retry',
  sendChunk: 'send-chunk',
  fixTypo: 'fix-typo',
  warmup: 'warmup',
  tick: 'tick',
};

// Типы инициативы (не числа — просто перечень).
export const initiativeTypes = ['question', 'thought', 'continuation', 'insomnia'];

// Персона по умолчанию (используется, если нет personas/*.md).
export const personas = {
  default: 'anya',
  seed: {
    anya: {
      name: 'anya',
      system: 'ты общаешься в телеграме как живой человек. тебя зовут аня. отвечай по-русски.',
      heartbeat: 'напиши короткое сообщение первым, как будто давно не общались.',
      model_profile: 'main',
    },
  },
};

// Тексты для юзера и куски системного промпта.
export const texts = {
  styleRules:
    'пиши строчными буквами, короткими естественными репликами, как в личной переписке. ' +
    'формат отправки: каждый фрагмент между разделителями ||| станет ОТДЕЛЬНЫМ сообщением в телеграме. ' +
    'перенос строки или пустая строка НЕ создают отдельное сообщение. ' +
    'если в ответе несколько самостоятельных мыслей, обязательно разделяй их точным разделителем |||. ' +
    'реакция на слова собеседника, развитие мысли и новый вопрос обычно идут отдельными сообщениями. ' +
    'внутри одной реплики обычно одно-два коротких предложения, без абзацев. ' +
    'обычно достаточно одной-трёх реплик; не дроби одну мысль искусственно и не добавляй текст ради количества. ' +
    'пример формата: ну и хорошо, что уже лучше) ||| побереги себя ещё немного ||| а на выходные какие планы? ' +
    'пример показывает только формат — не копируй его содержание. ' +
    'не ставь ||| в начале или конце ответа, не объясняй разделитель и не оформляй ответ в кавычки или блок кода. ' +
    'без списков, без разметки, без длинных абзацев.',
  searchHint:
    'если тебе не хватает свежих фактов, ответь ТОЛЬКО тегом <search>запрос</search> и больше ничем.',
  warmHint: 'пиши живо, шути, оставляй крючок.',
  reactHint:
    'если тема закрыта или тебе скинули мем/стикер, можно не писать ничего, а просто отреагировать: ответь ТОЛЬКО тегом <react>🔥</react> (один эмодзи). не злоупотребляй.',
  coldHint: 'ответь коротко, не навязывайся.',
  photoPrompt: 'что на картинке?',
  videoPrompt: 'что на видео?',
  initiative: {
    question: 'напиши так, будто просто вспомнил(а) о человеке — короткий вопрос по делу или ни о чём.',
    thought: 'поделись короткой мыслью или наблюдением, как всплыло в голове.',
    continuation: 'если разговор был недавно, можешь вернуться к нему; если тема остыла — не тяни её.',
    fresh: 'начни новую короткую реплику — не про старую тему, просто постучись.',
    insomnia: 'напиши, что не спится, по-человечески и тихо.',
    warmup: 'напиши второе короткое сообщение вдогонку, если уместно.',
  },
  initiativeSilence: 'вы не переписывались уже {span}.',
  initiativeStale: 'прошлая тема устарела — не продолжай её и не делай вид, что разговор был только что.',
  initiativeTail: 'не пиши приветствие заново, не упоминай, что ты бот.',
  summarizePrompt: 'сожми переписку в краткую память: кто о чём говорил, договорённости, важные детали. без воды.',
  summarizeSystem: 'ты сжимаешь переписку в краткую память.',
  moodHeader: 'настроение сегодня: ',
  moodTypes: ['сонный', 'бодрый', 'задумчивый', 'тёплый', 'взвинченный', 'спокойный'],
  factsHint:
    'если узнал о собеседнике что-то устойчивое (вкусы, привычки, факты о жизни), можешь дописать это тегом <fact>короткий факт</fact> в конец ответа. только важное и своими словами, не каждое сообщение.',
  factsHeader: 'что ты знаешь о собеседнике:',
  searchResultsHint: 'ответь пользователю, не упоминай поиск.',
  refusal: 'привет! я пока не могу с тобой общаться — бот закрыт для посторонних.',
  start: 'привет! я на связи. пиши как есть, я отвечу живо.',
  help:
    'команды:\n' +
    '/start — приветствие\n' +
    '/help — этот список\n' +
    '/bind <код> — привязать владельца\n' +
    '/status — состояние бота\n' +
    '/persona — персоны\n' +
    '/model — профиль LLM\n' +
    '/heartbeat — промпт инициативы\n' +
    '/mute <минут> — пауза инициативы\n' +
    '/reset — очистить чат\n' +
    '/whoami — кто ты\n' +
    '/initiative [N] — последние решения инициативы',
  alreadyBound: 'ты уже привязан как владелец.',
  bindOk: 'готово, код принят. теперь я твой бот.',
  bindWrong: 'код не подошёл.',
  bindRateLimited: 'слишком много попыток. подожди немного.',
  busy: 'я сейчас занят, напиши чуть позже.',
  llmError: 'что-то сломалось на моей стороне, попробуй ещё раз.',
  noLlmKey: 'бот ещё не настроен: в .env не вписан ключ LLM. скажи хозяину бота.',
  llmOverloaded: 'я сейчас перегружен, дай мне минутку.',
  noSearchCredits: 'не могу поискать сейчас.',
  noVoice: 'я пока не умею слушать голосовые — напиши текстом, пожалуйста.',
  noVision: 'я пока не вижу картинки — опиши словами, пожалуйста.',
  voiceFailed: 'не получилось разобрать голосовое, напиши текстом.',
  // Пометки для нейронки: они уходят в текст пользователя, чтобы модель
  // понимала, что это вложение, а не обычные слова.
  mediaNote: {
    photo: '[пользователь прислал фото]',
    photoFailed: '[пользователь прислал фото, но открыть его не получилось]',
    stickerEmoji: '[пользователь прислал стикер {emoji}]',
    stickerPlain: '[пользователь прислал стикер]',
    stickerAnimated: '[пользователь прислал анимированный стикер {emoji}, картинку не видно]',
    animation: '[пользователь прислал гифку{q}]',
    video: '[пользователь прислал видео{duration}{q}]',
    videoNote: '[пользователь прислал кружок-видеосообщение{duration}{q}]',
    previewSuffix: ', видно только превью (один кадр)',
    document: '[пользователь прислал файл {name}{mime}]',
    documentRead: '[файл {name}{mime}, содержимое ниже]',
    documentTruncated: '…[файл обрезан, прочитано {chars} символов]',
    documentFailed: '[файл {name}{mime}: прочитать не получилось]',
    location: '[пользователь прислал геолокацию: {lat}, {lon}]',
    contact: '[пользователь прислал контакт: {name} {phone}]',
    noName: 'без имени',
    duration: ', {seconds} с',
    mime: ', {mime}',
  },
  resetDone: 'чат очищен, начинаем с чистого листа.',
  muted: 'ок, помолчу {minutes} мин.',
  unknownCommand: 'не знаю такой команды. /help — список.',
  accessHelp:
    'управление доступом:\n' +
    '/access list — кто ещё может общаться\n' +
    '/access add <id> — разрешить человеку писать боту\n' +
    '/access remove <id> — закрыть доступ\n' +
    'id человек узнаёт, написав боту /whoami (пока доступ не открыт — не узнает, скажи свой).',
  sendHelp:
    'формат: /send <id> <текст> — отправить сообщение человеку от имени бота.\n' +
    'доступ у человека должен быть открыт через /access add <id>.',
  onlyOwner: 'это только для владельца.',
  accessOwnerImmutable: 'это владелец: его права не меняются через /access.',
  sendNotStarted: 'человек ещё не начал личный чат с ботом. пусть отправит /start.',
  sendDone: 'отправлено: {id} (частей: {parts}).',
  sendPartial: 'отправлено частей: {sent} из {total}. ошибка: {error}.',
  accessGranted: 'доступ разрешён: {id}. пусть человек напишет боту /start.',
  accessRevoked: 'доступ закрыт: {id}.',
  accessListEmpty: 'список доступа пуст.',
  accessListHead: 'доступ разрешён:\n',
  accessStarted: ' — чат начат',
  accessNotStarted: ' — ещё не написал боту',
  whoamiOwner: 'ты владелец. твой id: {id}',
  // Подсказки и ответы команд (раньше были захардкожены в core/commands.js).
  muteHelp: 'укажи минуты: /mute 30',
  modelList:
    'профиль: {current}\nдоступные: {names}\n/model <имя>',
  modelDefault: '(из персоны)',
  modelUnknown: 'нет такого профиля: {name}',
  modelSet: 'профиль: {name}',
  personaList:
    'персона: {current}\nдоступные: {names}\n/persona use <имя>\n/persona set <имя> <system|heartbeat|model_profile> <текст>',
  personaUnknown: 'нет такой персоны: {name}',
  personaSet: 'персона: {name}',
  personaSetHelp: 'формат: /persona set <имя> <system|heartbeat|model_profile> <текст>',
  personaUpdated: 'персона {name}: поле {field} обновлено',
  personaHelp: 'не понимаю. /persona — справка',
  heartbeatSet: 'heartbeat обновлён',
  heartbeatNow: 'инициатива: {result}',
  heartbeatSent: 'отправлена',
  heartbeatSkipped: 'пропуск ({reason})',
  heartbeatInfo:
    'heartbeat: {text}\n/heartbeat set <текст>\n/heartbeat now — запустить сейчас',
  whoamiGuest: 'твой id: {id}',
};

// Пути (только локальный адаптер; на tgcloud ФС нет).
export const paths = {
  dbFile: 'data/bot.sqlite',
  bindCodeFile: 'data/bind_code.txt',
  personasDir: 'personas',
};

export const config = {
  tuning,
  providers,
  search,
  timeZone,
  tasks,
  initiativeTypes,
  personas,
  texts,
  paths,
};

export default config;
