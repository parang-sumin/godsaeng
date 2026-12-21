#!/bin/bash
# Cloud Shell에서 실행: 새 앱(app.html)을 Firebase Hosting에 배포
set -e
rm -rf ~/gs && git clone -q https://github.com/parang-sumin/godsaeng.git ~/gs && cd ~/gs
mkdir -p public
cp app.html public/index.html
cp app.html board.html manifest.webmanifest icon-192.png icon-512.png apple-touch-icon.png public/
cat > firebase.json <<'J'
{"hosting":{"public":"public","headers":[{"source":"**/*.html","headers":[{"key":"Cache-Control","value":"no-cache"}]}]}}
J
firebase --version
firebase deploy --only hosting --project godsaeng-233c4 --non-interactive 2>&1 | tail -8
