#!/usr/bin/env bash
# Первый пуш проекта на GitHub.
#
# Использование:
#   GITHUB_TOKEN=... ./tools/push-github.sh my-repo        # создать репо и запушить
#   ./tools/push-github.sh git@github.com:user/repo.git    # запушить в готовый репо
#
# Токен берётся из окружения и нигде не сохраняется: в файлы, конфиг git и
# логи он не попадает. Нужен класс classic:repo (или fine-grained: Contents
# read/write + Administration write для создания репозитория).
set -euo pipefail
cd "$(dirname "$0")/.."

TARGET="${1:-}"
if [ -z "$TARGET" ]; then
  echo "нужен аргумент: имя репозитория (my-repo) или готовый URL (git@github.com:user/repo.git)"
  exit 1
fi

# git identity: без неё commit падает. Уважаем уже настроенную.
if [ -z "$(git config user.email 2>/dev/null || true)" ]; then
  git config user.email "${GIT_EMAIL:-ai-bot@localhost}"
  git config user.name "${GIT_NAME:-$(whoami)}"
fi

# Репозиторий мог ещё не существовать — инициализируем.
if [ ! -d .git ]; then
  git init -q -b main
fi

# .env, база и логи не должны попасть в историю.
git add -A
if ! git diff --cached --quiet; then
  git commit -q -m "Телеграм-бот для общения как живой человек"
fi

case "$TARGET" in
  *://*|git@*|ssh://*)
    REMOTE="$TARGET"
    ;;
  *)
    # Короткое имя: создаём репозиторий через GitHub API.
    if [ -z "${GITHUB_TOKEN:-}" ]; then
      echo "для создания репозитория нужен GITHUB_TOKEN (или передай готовый URL):"
      echo "  GITHUB_TOKEN=ghp_... ./tools/push-github.sh my-repo"
      exit 1
    fi
    VISIBILITY="private"
    if [ "${2:-}" = "--public" ]; then
      VISIBILITY="public"
    fi
    echo "создаю репозиторий $TARGET ($VISIBILITY)..."
    RESPONSE="$(curl -sS -X POST https://api.github.com/user/repos \
      -H "Authorization: Bearer $GITHUB_TOKEN" \
      -H "Accept: application/vnd.github+json" \
      -d "{\"name\":\"$TARGET\",\"private\":$([ "$VISIBILITY" = private ] && echo true || echo false)}")"
    CLONE_URL="$(printf '%s' "$RESPONSE" | grep -o '"clone_url"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | sed 's/.*"\([^"]*\)"$/\1/')"
    if [ -z "$CLONE_URL" ]; then
      echo "GitHub не создал репозиторий. Ответ API:"
      printf '%s\n' "$RESPONSE"
      exit 1
    fi
    # В remote кладём HTTPS-адрес без токена: пушим им же по заголовку.
    REMOTE="$CLONE_URL"
    ;;
esac

echo "remote: $REMOTE"
if git remote get-url origin >/dev/null 2>&1; then
  git remote set-url origin "$REMOTE"
else
  git remote add origin "$REMOTE"
fi

# Токен передаём только в этой команде, в конфиг git он не пишется.
if [ -n "${GITHUB_TOKEN:-}" ]; then
  git -c "http.https://github.com/.extraheader=Authorization: Bearer $GITHUB_TOKEN" \
    push -u origin HEAD
else
  git push -u origin HEAD
fi

echo "готово: $REMOTE"
