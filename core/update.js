// Нормализация входящего обновления Telegram в простое внутреннее событие.
// Чистая функция над данными: ни сети, ни API, ни Node.

export function normalizeUpdate(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const msg = raw.message === undefined ? raw.edited_message : raw.message;
  if (!msg || typeof msg !== 'object') {
    return null;
  }
  const chat = msg.chat;
  if (!chat || chat.type === 'channel') {
    return null;
  }
  const from = msg.from;
  if (!from || typeof from.id !== 'number') {
    return null;
  }

  let text = '';
  if (typeof msg.text === 'string') {
    text = msg.text;
  } else if (typeof msg.caption === 'string') {
    text = msg.caption;
  }

  let kind = 'text';
  let fileId = null;
  let mime = null;
  // Метаданные вложения: что модель должна знать о нём помимо текста.
  const meta = {};

  // Порядок важен: у фото есть вложенные размеры, у анимации — и документ,
  // и animation, поэтому смотрим самое специфичное первым.
  if (msg.voice) {
    kind = 'voice';
    fileId = msg.voice.file_id === undefined ? null : msg.voice.file_id;
    mime = msg.voice.mime_type === undefined ? null : msg.voice.mime_type;
  } else if (msg.audio) {
    kind = 'voice';
    fileId = msg.audio.file_id === undefined ? null : msg.audio.file_id;
    mime = msg.audio.mime_type === undefined ? null : msg.audio.mime_type;
  } else if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    // В массиве размеры по возрастанию — берём самый большой (последний).
    const largest = msg.photo[msg.photo.length - 1];
    kind = 'photo';
    fileId = largest.file_id === undefined ? null : largest.file_id;
    mime = 'image/jpeg';
  } else if (msg.animation) {
    // Гифка: Telegram шлёт её и как animation, и как document.
    kind = 'animation';
    fileId = msg.animation.file_id === undefined ? null : msg.animation.file_id;
    mime = msg.animation.mime_type === undefined ? 'image/gif' : msg.animation.mime_type;
    meta.animated = true;
    const thumb = pickThumb(msg.animation);
    if (thumb !== null) {
      meta.thumbFileId = thumb;
    }
  } else if (msg.sticker) {
    kind = 'sticker';
    fileId = msg.sticker.file_id === undefined ? null : msg.sticker.file_id;
    mime = msg.sticker.mime_type === undefined ? null : msg.sticker.mime_type;
    if (typeof msg.sticker.emoji === 'string' && msg.sticker.emoji.length > 0) {
      meta.emoji = msg.sticker.emoji;
    }
    // Анимированный стикер (.tgs) — векторный Lottie, картинкой не отдаётся.
    meta.animated =
      msg.sticker.is_animated === true ||
      msg.sticker.is_video === true ||
      (typeof msg.sticker.file_name === 'string' && msg.sticker.file_name.endsWith('.tgs'));
    const thumb = pickThumb(msg.sticker);
    if (thumb !== null) {
      meta.thumbFileId = thumb;
    }
  } else if (msg.video_note) {
    kind = 'video_note';
    fileId = msg.video_note.file_id === undefined ? null : msg.video_note.file_id;
    mime = msg.video_note.mime_type === undefined ? null : msg.video_note.mime_type;
    if (typeof msg.video_note.duration === 'number') {
      meta.durationSec = msg.video_note.duration;
    }
  } else if (msg.video) {
    kind = 'video';
    fileId = msg.video.file_id === undefined ? null : msg.video.file_id;
    mime = msg.video.mime_type === undefined ? null : msg.video.mime_type;
    if (typeof msg.video.duration === 'number') {
      meta.durationSec = msg.video.duration;
    }
    const thumb = pickThumb(msg.video);
    if (thumb !== null) {
      meta.thumbFileId = thumb;
    }
  } else if (msg.document) {
    kind = 'document';
    fileId = msg.document.file_id === undefined ? null : msg.document.file_id;
    mime = msg.document.mime_type === undefined ? null : msg.document.mime_type;
    if (typeof msg.document.file_name === 'string') {
      meta.fileName = msg.document.file_name;
    }
  } else if (msg.location) {
    kind = 'location';
    meta.latitude = msg.location.latitude;
    meta.longitude = msg.location.longitude;
  } else if (msg.contact) {
    kind = 'contact';
    meta.firstName = msg.contact.first_name === undefined ? '' : msg.contact.first_name;
    meta.lastName = msg.contact.last_name === undefined ? '' : msg.contact.last_name;
    meta.phoneNumber = msg.contact.phone_number === undefined ? '' : msg.contact.phone_number;
  }

  // Текст остаётся как был: подпись к вложению (caption) — тоже текст юзера,
  // а пометку о самом вложении добавит pipeline.
  if (kind === 'text' && text.length === 0) {
    // Опросы, джойны и прочее без текста — не наш случай.
    return null;
  }

  // В группах бот отвечает не на всё: только когда его позвали по @имени
  // или ответили на его сообщение. Данные для этого берём из апдейта.
  const entities = Array.isArray(msg.entities)
    ? msg.entities
    : Array.isArray(msg.caption_entities)
      ? msg.caption_entities
      : [];
  const mentioned = entities.some((entity) => entity.type === 'mention' || entity.type === 'text_mention');
  const responseToBot =
    msg.reply_to_message &&
    msg.reply_to_message.from &&
    msg.reply_to_message.from.is_bot === true;

  const event = {
    updateId: raw.update_id === undefined ? null : raw.update_id,
    addressed: mentioned || Boolean(responseToBot),
    chatId: String(chat.id),
    chatType: chat.type,
    userId: String(from.id),
    text,
    kind,
    fileId,
    mime,
    messageId: msg.message_id === undefined ? null : msg.message_id,
  };
  if (Object.keys(meta).length > 0) {
    event.meta = meta;
  }
  return event;
}

// Пометка для модели: что именно прислали. Возвращает текст без подписи
// юзера — подпись (caption) остаётся отдельно и склеивается с пометкой.
// hasImage — увидела ли модель картинку вложения (превью или превью-кадр):
// тогда учим модель не путать «вижу» и «сказали, что это видео».
export function attachmentNote(ev, note, hasImage) {
  const meta = ev.meta === undefined ? {} : ev.meta;
  const duration = typeof meta.durationSec === 'number'
    ? note.duration.replace('{seconds}', String(meta.durationSec))
    : '';

  if (ev.kind === 'photo') {
    return note.photoFailed === undefined || hasImage ? note.photo : note.photoFailed;
  }
  if (ev.kind === 'sticker') {
    const emoji = meta.emoji === undefined ? '' : meta.emoji;
    if (meta.animated === true) {
      return note.stickerAnimated.replace('{emoji}', emoji.length > 0 ? ' ' + emoji : '');
    }
    if (emoji.length > 0) {
      return note.stickerEmoji.replace('{emoji}', emoji);
    }
    return note.stickerPlain;
  }
  if (ev.kind === 'animation') {
    return note.animation.replace('{q}', hasImage ? note.previewSuffix : '');
  }
  if (ev.kind === 'video') {
    return note.video
      .replace('{duration}', duration)
      .replace('{q}', hasImage ? note.previewSuffix : '');
  }
  if (ev.kind === 'video_note') {
    return note.videoNote
      .replace('{duration}', duration)
      .replace('{q}', hasImage ? note.previewSuffix : '');
  }
  if (ev.kind === 'document') {
    const name = typeof meta.fileName === 'string' && meta.fileName.length > 0 ? meta.fileName : note.noName;
    const mime = ev.mime === null || ev.mime === undefined ? '' : note.mime.replace('{mime}', ev.mime);
    return note.document.replace('{name}', name).replace('{mime}', mime);
  }
  if (ev.kind === 'location') {
    return note.location
      .replace('{lat}', String(meta.latitude))
      .replace('{lon}', String(meta.longitude));
  }
  if (ev.kind === 'contact') {
    const fullName = String(meta.firstName) + (String(meta.lastName).length > 0 ? ' ' + meta.lastName : '');
    return note.contact.replace('{name}', fullName).replace('{phone}', String(meta.phoneNumber));
  }
  return '';
}

// Самый крупный доступный thumbnail из вложения (Telegram кладёт их в разном
// виде: у стикера thumb, у видео thumb, у анимации thumbnail).
function pickThumb(holder) {
  if (!holder || typeof holder !== 'object') {
    return null;
  }
  if (Array.isArray(holder.thumbnail) && holder.thumbnail.length > 0) {
    const largest = holder.thumbnail[holder.thumbnail.length - 1];
    return largest && typeof largest.file_id === 'string' ? largest.file_id : null;
  }
  if (holder.thumb && typeof holder.thumb.file_id === 'string') {
    return holder.thumb.file_id;
  }
  if (Array.isArray(holder.thumbs) && holder.thumbs.length > 0) {
    const largest = holder.thumbs[holder.thumbs.length - 1];
    return largest && typeof largest.file_id === 'string' ? largest.file_id : null;
  }
  return null;
}
