import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config/config.js';
import { validateConfig, assertConfig } from '../core/config-validate.js';

function broken(mutate) {
  const copy = structuredClone(config);
  mutate(copy);
  return copy;
}

// [описание, мутация, фрагмент ожидаемой проблемы]
const CASES = [
  ['профиль по умолчанию не существует', (c) => { c.providers.default = 'нет'; }, 'providers.default'],
  ['нет base_url', (c) => { delete c.providers.profiles.main.base_url; }, 'providers.profiles.main.base_url'],
  ['нет api_key_env', (c) => { delete c.providers.profiles.main.api_key_env; }, 'providers.profiles.main.api_key_env'],
  ['нет model', (c) => { delete c.providers.profiles.main.model; }, 'providers.profiles.main.model'],
  ['timeout не положительный', (c) => { c.providers.profiles.main.timeout = 0; }, 'timeout'],
  ['max_tokens не положительный', (c) => { c.providers.profiles.main.max_tokens = -1; }, 'max_tokens'],
  ['temperature не число', (c) => { c.providers.profiles.main.temperature = 'тепло'; }, 'temperature'],
  ['audio без audio_model', (c) => { delete c.providers.profiles.main.audio_model; }, 'audio_model'],
  ['retries отрицательный', (c) => { c.providers.profiles.main.retries = -1; }, 'retries'],
  ['персона ссылается на чужой профиль', (c) => { c.personas.seed.anya.model_profile = 'нет'; }, 'personas.seed.anya.model_profile'],
  ['нет ни одной персоны', (c) => { c.personas.seed = {}; }, 'personas.seed'],
  ['personas.default пустой', (c) => { c.personas.default = ''; }, 'personas.default'],
  ['ночь: начало не меньше конца', (c) => { c.tuning.initiative.nightStartHour = 9; }, 'nightStartHour'],
  ['шанс меньше нуля', (c) => { c.tuning.initiative.hotChance = -0.1; }, 'hotChance'],
  ['шанс больше единицы', (c) => { c.tuning.initiative.maxChance = 1.5; }, 'maxChance'],
  ['шанс не число', (c) => { c.tuning.initiative.base = 'много'; }, 'initiative.base'],
  ['штраф вне 0..1', (c) => { c.tuning.initiative.ignorePenalty = 2; }, 'ignorePenalty'],
  ['лимит равен нулю', (c) => { c.tuning.budget.llmCallsPerDay = 0; }, 'budget.llmCallsPerDay'],
  ['лимит не число', (c) => { c.tuning.search.dailyLimit = null; }, 'search.dailyLimit'],
  ['minChance больше maxChance', (c) => { c.tuning.initiative.minChance = 0.95; }, 'minChance'],
  ['горячее окно вывернуто', (c) => { c.tuning.initiative.hotWindowStartMs = 999999; }, 'hotWindowStartMs'],
  [
    'горячее окно заходит за скуку',
    (c) => { c.tuning.initiative.hotWindowEndMs = c.tuning.initiative.boredomStartMs * 2; },
    'hotWindowEndMs',
  ],
  ['разогрев вывернут', (c) => { c.tuning.initiative.warmupMinMs = 999999; }, 'warmupMinMs'],
  ['warmth.min не меньше max', (c) => { c.tuning.warmth.min = 100; }, 'warmth.min'],
  ['coldThreshold не меньше warmThreshold', (c) => { c.tuning.warmth.coldThreshold = 90; }, 'coldThreshold'],
  ['keepRecent больше maxMessages', (c) => { c.tuning.memory.keepRecent = 999; }, 'keepRecent'],
  ['нет коэффициента дня недели', (c) => { delete c.tuning.initiative.weekdayCoef.sat; }, 'weekdayCoef.sat'],
  ['коэффициент дня не положительный', (c) => { c.tuning.initiative.weekdayCoef.sun = 0; }, 'weekdayCoef.sun'],
  ['нет типа insomnia', (c) => { c.initiativeTypes = ['question']; }, 'insomnia'],
  ['нет дневных типов', (c) => { c.initiativeTypes = ['insomnia']; }, 'дневной тип'],
  ['нет search.url', (c) => { c.search.url = ''; }, 'search.url'],
  ['нет search.apiKeyEnv', (c) => { delete c.search.apiKeyEnv; }, 'search.apiKeyEnv'],
  ['нет timeZone', (c) => { c.timeZone = ''; }, 'timeZone'],
  ['пустое имя задачи', (c) => { c.tasks.flush = ''; }, 'tasks.flush'],
];

test('рабочий конфиг проходит валидацию', () => {
  assert.deepEqual(validateConfig(config), []);
  assert.doesNotThrow(() => {
    assertConfig(config);
  });
});

test('каждое нарушение даёт понятную проблему', () => {
  for (const [name, mutate, fragment] of CASES) {
    const problems = validateConfig(broken(mutate));
    assert.ok(
      problems.some((problem) => problem.includes(fragment)),
      name + ': нет проблемы про «' + fragment + '». Получено: ' + JSON.stringify(problems),
    );
  }
});

test('битые вложенные секции не дают TypeError', () => {
  const cases = [
    ['tuning.initiative', (c) => { c.tuning.initiative = null; }],
    ['tuning.initiative.weekdayCoef', (c) => { c.tuning.initiative.weekdayCoef = null; }],
    ['tuning.warmth', (c) => { c.tuning.warmth = 'строка'; }],
    ['providers.profiles', (c) => { c.providers.profiles = null; }],
    ['personas', (c) => { c.personas = null; }],
    ['texts', (c) => { c.texts = []; }],
    ['paths', (c) => { c.paths = null; }],
    ['tuning', (c) => { c.tuning = undefined; }],
  ];
  for (const [name, mutate] of cases) {
    let problems = null;
    assert.doesNotThrow(() => {
      problems = validateConfig(broken(mutate));
    }, name + ': валидатор не должен бросать');
    assert.ok(Array.isArray(problems) && problems.length > 0, name + ': должна быть хотя бы одна проблема');
  }
});

test('assertConfig падает с понятным сообщением, без стектрейса', () => {
  let caught = null;
  try {
    assertConfig(
      broken((c) => {
        c.providers.default = 'нет';
        c.tuning.budget.llmCallsPerDay = 0;
      }),
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'должен был упасть');
  assert.equal(caught.name, 'ConfigError');
  assert.ok(caught.message.startsWith('Некорректный конфиг:'));
  assert.ok(caught.message.includes('providers.default'));
  assert.ok(caught.message.includes('budget.llmCallsPerDay'));
  assert.equal(caught.problems.length, 2);
  assert.ok(!caught.message.includes('    at '), 'в сообщении не должно быть стектрейса');
});
