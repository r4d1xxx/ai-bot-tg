#!/usr/bin/env bash
# Запуск бота. Сам находит Node — в этой системе его нет в PATH.
# Использование:  ./start.sh
set -u

# Переходим в каталог проекта, откуда бы скрипт ни вызвали.
cd "$(dirname "$0")" || exit 1

# Ищем node: сначала явно указанный NODE_BIN, потом PATH, потом известные места.
NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ]; then
  for candidate in \
    "$HOME/.local/opt/node/bin/node" \
    "$HOME/.nvm/versions/node"/*/bin/node \
    /usr/local/bin/node \
    /usr/bin/node \
    /opt/node/bin/node
  do
    if [ -x "$candidate" ]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ]; then
  echo "Не нашёл Node.js."
  echo ""
  echo "Варианты:"
  echo "  1) Если Node уже установлен, но не в PATH — укажи путь вручную:"
  echo "     NODE_BIN=/путь/к/node ./start.sh"
  echo "  2) Или добавь его в PATH на сессию:"
  echo "     export PATH=\"\$HOME/.local/opt/node/bin:\$PATH\""
  echo ""
  echo "Нужен Node 24 или новее (проверено на 26)."
  exit 1
fi

# Проверяем версию: нужен >= 24 (node:sqlite без флага).
NODE_VERSION="$("$NODE_BIN" -v 2>/dev/null | sed 's/^v//')"
NODE_MAJOR="${NODE_VERSION%%.*}"
if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -lt 24 ] 2>/dev/null; then
  echo "Найден Node v$NODE_VERSION — слишком старый."
  echo "Нужен Node 24 или новее. На 22.x бот не запустится без флага --experimental-sqlite."
  exit 1
fi

# Проверяем, что файлы проекта на месте: иначе пользователь получит
# многоэтажный трейсбек Node вместо понятной причины.
if [ ! -f adapters/node/main.js ]; then
  echo "Не нахожу файлы бота: adapters/node/main.js отсутствует."
  echo ""
  echo "Похоже, start.sh лежит не в каталоге проекта или скопирован один."
  echo "Запускай так:"
  echo "  cd /home/china/.zcode/workspace/508bc766-294e-4213-8836-2fc6182e9a66"
  echo "  ./start.sh"
  exit 1
fi

# Без .env бот не запустится — говорим об этом заранее и понятно.
if [ ! -f .env ]; then
  echo "Нет файла .env — бот не знает токен."
  echo ""
  echo "Сделай так:"
  echo "  cp .env.example .env"
  echo "затем открой .env любым редактором и впиши:"
  echo "  BOT_TOKEN   — токен бота от @BotFather (обязательно)"
  echo "  LLM_API_KEY — ключ LLM (обязательно, иначе бот не сможет отвечать)"
  echo "  SERPER_API_KEY — ключ Serper для веб-поиска (необязательно)"
  echo ""
  exit 1
fi

# Проверяем BOT_TOKEN по формату Telegram: цифры, двоеточие, длинный хвост.
# Так ловятся и образец из .env.example, и обрезанный токен — без ложных
# срабатываний на слова вроде «fake» внутри настоящего токена.
# Значение токена: поддерживаем «export KEY=...» и кавычки, как env.js.
read_value() {
  local key="$1"
  local line
  line="$(grep -E "^(export[[:space:]]+)?${key}=" .env 2>/dev/null | head -1)"
  [ -z "$line" ] && { printf ''; return; }
  line="${line#*=}"

  # Один проход по строке: срезаем комментарий вне кавычек и сами кавычки.
  # Делаем это на awk с простыми правилами, без экранирования кавычек в shell.
  printf '%s\n' "$line" | awk '
    {
      q = ""
      out = ""
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (q != "") {
          if (c == q) { q = ""; continue }
          out = out c
          continue
        }
        if (c == "\"" || c == "\047") { q = c; continue }
        if (c == "#") { break }
        out = out c
      }
      gsub(/[[:space:]]/, "", out)
      printf "%s", out
    }'
}
TOKEN_LINE="$(read_value BOT_TOKEN)"
if [ -z "$TOKEN_LINE" ]; then
  echo "BOT_TOKEN в .env пустой — бот не знает, к какому боту подключаться."
  echo ""
  echo "Открой .env и впиши токен от @BotFather:"
  echo "  BOT_TOKEN=1234567890:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"
  exit 1
fi
if ! printf '%s' "$TOKEN_LINE" | grep -qE '^[0-9]{6,}:[A-Za-z0-9_-]{30,}$'; then
  echo "BOT_TOKEN не похож на настоящий."
  echo ""
  echo "Настоящий токен от @BotFather выглядит так:"
  echo "  1234567890:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"
  echo "(цифры, двоеточие, длинный хвост без пробелов)"
  echo ""
  echo "Сейчас в .env: ${TOKEN_LINE:0:20}..."
  exit 1
fi

# LLM-ключ не обязателен для старта, но без него бот не ответит ни на что.
LLM_LINE="$(read_value LLM_API_KEY)"
if [ -z "$LLM_LINE" ] || printf '%s' "$LLM_LINE" | grep -qi 'вставь'; then
  echo "ВНИМАНИЕ: LLM_API_KEY не задан."
  echo "Бот запустится и будет принимать сообщения, но отвечать не сможет —"
  echo "в ответ на любое сообщение придёт «бот не настроен»."
  echo "Впиши LLM_API_KEY в .env, чтобы он заработал."
  echo ""
fi

echo "Node: $NODE_BIN (v$NODE_VERSION)"
echo "Запускаю бота. Остановить: Ctrl+C."
echo ""

exec "$NODE_BIN" adapters/node/main.js
