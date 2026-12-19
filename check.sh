#!/usr/bin/env bash
# Проверки проекта: запреты в core/ и мёртвые ключи конфига.
# Использование:  ./check.sh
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
  echo "  NODE_BIN=/путь/к/node ./check.sh"
  exit 1
fi

echo "Node: $NODE_BIN"
"$NODE_BIN" tools/check-core.js || exit 1
"$NODE_BIN" tools/check-config.js || exit 1
