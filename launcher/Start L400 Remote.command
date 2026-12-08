#!/bin/sh
# L400 Remote launcher (Mac/Linux): serves the pages on localhost and opens them in Chrome.
# Browsers only allow Bluetooth (the remote) and USB (the installer) on localhost or https.
cd "$(dirname "$0")" || exit 1
ROOT=app
[ -d "$ROOT" ] || ROOT=../web          # inside the git repo
PORT=8338
URL="http://127.0.0.1:$PORT/index.html"

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 is needed. On a Mac, run: xcode-select --install"
  exit 1
fi

echo ""
echo "  L400 Remote is running at $URL"
echo "  Keep this window open while you use it. Close it (or press Ctrl+C) when you are done."
echo ""
(
  sleep 1
  if [ "$(uname)" = Darwin ]; then
    open -a "Google Chrome" "$URL" 2>/dev/null || open -a "Microsoft Edge" "$URL" 2>/dev/null || open "$URL"
  else
    xdg-open "$URL" >/dev/null 2>&1 || echo "Open $URL in Chrome."
  fi
) &
exec python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$ROOT"
