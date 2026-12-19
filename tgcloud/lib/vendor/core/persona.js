// B8 — персоны. Чистый разбор personas/*.md и обратная сборка.
// Формат файла:
//   ---
//   name: anya
//   model_profile: main
//   ---
//   системный промпт...
//
//   ## heartbeat
//   промпт для инициативы...

const HEARTBEAT_MARKER = '## heartbeat';

export function parsePersonaMarkdown(text, fallbackName) {
  const lines = String(text).split('\n');
  const meta = {};
  let index = 0;

  if (lines[index] !== undefined && lines[index].trim() === '---') {
    index += 1;
    while (index < lines.length && lines[index].trim() !== '---') {
      const line = lines[index];
      const colon = line.indexOf(':');
      if (colon > 0) {
        meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
      }
      index += 1;
    }
    index += 1;
  }

  const body = lines.slice(index).join('\n');
  const markerPos = body.indexOf(HEARTBEAT_MARKER);
  let system = body;
  let heartbeat = '';
  if (markerPos >= 0) {
    system = body.slice(0, markerPos);
    heartbeat = body.slice(markerPos + HEARTBEAT_MARKER.length);
  }

  return {
    name: meta.name === undefined || meta.name.length === 0 ? fallbackName : meta.name,
    system: system.trim(),
    heartbeat: heartbeat.trim(),
    model_profile: meta.model_profile === undefined ? '' : meta.model_profile,
  };
}

export function personaToMarkdown(persona) {
  return [
    '---',
    'name: ' + persona.name,
    'model_profile: ' + persona.model_profile,
    '---',
    persona.system,
    '',
    HEARTBEAT_MARKER,
    persona.heartbeat,
    '',
  ].join('\n');
}
