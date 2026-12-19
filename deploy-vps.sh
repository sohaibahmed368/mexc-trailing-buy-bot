#!/bin/bash
set -e

echo "================================================================================"
echo "MEXC DIP-GRID BOT — VPS AUTO-DEPLOY"
echo "================================================================================"

BOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
echo "Working directory: $BOT_DIR"

# 1. Backup live cards & credentials before pull (never overwrite valid BOT_DIR credentials with stale ~/www)
mkdir -p /tmp/mexc_bot_backup
[ -s "$BOT_DIR/backend/data/cards.json" ] && cp -f "$BOT_DIR/backend/data/cards.json" /tmp/mexc_bot_backup/cards.json || true
if [ -s "$BOT_DIR/backend/config/credentials.json" ]; then
  cp -f "$BOT_DIR/backend/config/credentials.json" /tmp/mexc_bot_backup/credentials.json
elif [ -s "$HOME/www/backend/config/credentials.json" ]; then
  cp -f "$HOME/www/backend/config/credentials.json" /tmp/mexc_bot_backup/credentials.json
fi

# 2. Pull latest clean code from GitHub main
git fetch origin main
git reset --hard origin/main
git clean -fd -e backend/config/credentials.json -e backend/data/cards.json -e backend/data/cards.bak.json

# 3. Install backend production deps & restore persistent state
cd "$BOT_DIR/backend"
npm install --omit=dev
cd "$BOT_DIR"

mkdir -p "$BOT_DIR/backend/data" "$BOT_DIR/backend/config" "$BOT_DIR/backend/public"
[ -f /tmp/mexc_bot_backup/cards.json ] && cp -f /tmp/mexc_bot_backup/cards.json "$BOT_DIR/backend/data/cards.json" || true
[ -f /tmp/mexc_bot_backup/credentials.json ] && cp -f /tmp/mexc_bot_backup/credentials.json "$BOT_DIR/backend/config/credentials.json" || true

# Sync frontend build to backend/public
if [ -d "$BOT_DIR/frontend/dist" ]; then
  cp -rf "$BOT_DIR/frontend/dist/"* "$BOT_DIR/backend/public/"
fi

# Sync with ~/www if used by Nginx/PM2
if [ -d "$HOME/www" ] && [ "$BOT_DIR" != "$HOME/www" ]; then
  mkdir -p "$HOME/www/backend/data" "$HOME/www/backend/config" "$HOME/www/backend/public" "$HOME/www/frontend/dist"
  cp -f "$BOT_DIR/backend/"*.js "$HOME/www/backend/" 2>/dev/null || true
  cp -f "$BOT_DIR/backend/package.json" "$HOME/www/backend/package.json" 2>/dev/null || true
  cp -rf "$BOT_DIR/backend/public/"* "$HOME/www/backend/public/" 2>/dev/null || true
  cp -rf "$BOT_DIR/backend/public/"* "$HOME/www/frontend/dist/" 2>/dev/null || true
  [ -f "$BOT_DIR/backend/config/credentials.json" ] && cp -f "$BOT_DIR/backend/config/credentials.json" "$HOME/www/backend/config/credentials.json" || true
fi

# Reload Nginx if present
( sudo systemctl reload nginx 2>/dev/null || sudo nginx -s reload 2>/dev/null || true )

# 4. Restart PM2 cleanly
npx pm2 delete all 2>/dev/null || true
sleep 1
npx pm2 start "$BOT_DIR/backend/server.js" --name "mexc-bot"
npx pm2 save

sleep 2
echo "Health Check:"
curl -s http://127.0.0.1:8100/health || true
echo ""
echo "Deployment complete!"
