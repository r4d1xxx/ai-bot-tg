#!/usr/bin/env bash
# Запуск всех тестов. Сам находит Node — в этой системе его нет в PATH.
# Использование:  ./test.sh
set -u
cd "$(dirname "$0")" || exit 1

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
  echo "Не нашёл Node.js. Задай путь вручную:"
  echo "  NODE_BIN=/путь/к/node ./test.sh"
  exit 1
fi

echo "Node: $NODE_BIN"
# Без аргументов — все тесты. С аргументом — конкретный файл или каталог.
if [ "$#" -gt 0 ]; then
  exec "$NODE_BIN" --test "$@"
fi
exec "$NODE_BIN" --test test/
