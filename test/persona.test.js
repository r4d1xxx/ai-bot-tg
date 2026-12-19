import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePersonaMarkdown, personaToMarkdown } from '../core/persona.js';
import { buildSystemPrompt, buildMessages, buildInitiativeMessages } from '../core/prompt.js';
import { tuning, texts } from '../config/config.js';

const SOURCE = `---
name: anya
model_profile: main
---
ты общаешься как живой человек.

## heartbeat
напиши первой, если давно не общались.
`;

test('разбор personas/*.md', () => {
  const persona = parsePersonaMarkdown(SOURCE, 'fallback');
  assert.equal(persona.name, 'anya');
  assert.equal(persona.model_profile, 'main');
  assert.equal(persona.system, 'ты общаешься как живой человек.');
  assert.equal(persona.heartbeat, 'напиши первой, если давно не общались.');
});

test('разбор без frontmatter: имя из файла', () => {
  const persona = parsePersonaMarkdown('просто системный промпт', 'masha');
  assert.equal(persona.name, 'masha');
  assert.equal(persona.system, 'просто системный промпт');
  assert.equal(persona.heartbeat, '');
  assert.equal(persona.model_profile, '');
});

test('разбор без секции heartbeat', () => {
  const persona = parsePersonaMarkdown('---\nname: x\n---\nтело', 'x');
  assert.equal(persona.system, 'тело');
  assert.equal(persona.heartbeat, '');
});

test('круговой переход md -> объект -> md', () => {
  const persona = parsePersonaMarkdown(SOURCE, 'anya');
  const again = parsePersonaMarkdown(personaToMarkdown(persona), 'anya');
  assert.deepEqual(again, persona);
});

test('системный промпт: стиль, поиск, время', () => {
  const prompt = buildSystemPrompt({
    persona: { system: 'ты аня' },
    warmth: 50,
    local: { hm: '15:00', weekday: 'fri' },
    searchEnabled: true,
  });
  assert.ok(prompt.includes('ты аня'));
  assert.ok(prompt.includes(texts.styleRules));
  assert.ok(prompt.includes(texts.searchHint));
  assert.ok(prompt.includes('15:00'));
  assert.ok(prompt.includes('пятница'));
  assert.ok(!prompt.includes(texts.warmHint));
  assert.ok(!prompt.includes(texts.coldHint));
});

test('системный промпт: подсказки warmth', () => {
  const warm = buildSystemPrompt({
    persona: { system: 'x' },
    warmth: tuning.warmth.warmThreshold + 1,
    local: { hm: '15:00', weekday: 'fri' },
    searchEnabled: false,
  });
  assert.ok(warm.includes(texts.warmHint));

  const cold = buildSystemPrompt({
    persona: { system: 'x' },
    warmth: tuning.warmth.coldThreshold - 1,
    local: { hm: '15:00', weekday: 'fri' },
    searchEnabled: false,
  });
  assert.ok(cold.includes(texts.coldHint));
  assert.ok(!cold.includes(texts.searchHint));
});

test('сообщения: история, память и текущая реплика', () => {
  const messages = buildMessages({
    system: 'система',
    summary: 'мы говорили о кино',
    history: [
      { role: 'user', content: 'привет' },
      { role: 'assistant', content: 'и тебе привет' },
    ],
    userText: 'как дела',
    image: null,
  });
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[1].content.includes('мы говорили о кино'));
  assert.equal(messages[2].content, 'привет');
  assert.equal(messages[3].content, 'и тебе привет');
  assert.deepEqual(messages[4], { role: 'user', content: 'как дела' });
});

test('сообщения с картинкой: base64 в image_url', () => {
  const messages = buildMessages({
    system: 's',
    summary: null,
    history: [],
    userText: '',
    image: { mime: 'image/jpeg', base64: 'AQID' },
  });
  const last = messages[messages.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(last.content[0].type, 'text');
  assert.equal(last.content[0].text, texts.photoPrompt);
  assert.deepEqual(last.content[1], {
    type: 'image_url',
    image_url: { url: 'data:image/jpeg;base64,AQID' },
  });
});

test('сообщения инициативы: heartbeat + тип', () => {
  const messages = buildInitiativeMessages({
    system: 's',
    summary: null,
    history: [],
    heartbeat: 'напиши первой',
    type: 'question',
  });
  const last = messages[messages.length - 1];
  assert.ok(last.content.includes('напиши первой'));
  assert.ok(last.content.includes(texts.initiative.question));
  assert.ok(last.content.includes(texts.initiativeTail));
  // Без elapsedMs про тишину молчим: не выдумываем то, чего не знаем.
  assert.ok(!last.content.includes(texts.initiativeStale));
});

test('системный промпт: в время входит дата словами', () => {
  const prompt = buildSystemPrompt({
    persona: { system: 'x' },
    warmth: 50,
    local: { hm: '15:00', weekday: 'fri', year: 2026, month: 12, day: 19 },
    searchEnabled: false,
  });
  assert.ok(prompt.includes('19 декабря 2026'), prompt);
});

test('инициатива: после долгой тишины сказано сколько прошло и тема не тянется', () => {
  const messages = buildInitiativeMessages({
    system: 's',
    summary: null,
    history: [],
    heartbeat: 'напиши первой',
    type: 'continuation',
    elapsedMs: 50 * 60 * 60 * 1000, // больше суток
  });
  const last = messages[messages.length - 1];
  assert.ok(last.content.includes('2 дня 2 часа'), last.content);
  assert.ok(last.content.includes(texts.initiativeStale));
  // «Продолжить прошлую тему» после такой тишины больше не просим.
  assert.ok(!last.content.includes(texts.initiative.continuation));
  assert.ok(last.content.includes(texts.initiative.fresh));
});

test('инициатива: короткая тишина сохраняет continuation', () => {
  const messages = buildInitiativeMessages({
    system: 's',
    summary: null,
    history: [],
    heartbeat: 'напиши первой',
    type: 'continuation',
    elapsedMs: 2 * 60 * 60 * 1000,
  });
  const last = messages[messages.length - 1];
  assert.ok(last.content.includes(texts.initiative.continuation));
  assert.ok(!last.content.includes(texts.initiativeStale));
  assert.ok(last.content.includes('2 часа'));
});
