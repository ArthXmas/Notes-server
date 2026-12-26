#!/usr/bin/env bash
# Runs notes-server.zip exactly the way the HexOS YAML does: stock node:22-alpine, as the TrueNAS apps
# user (568), with the YAML's own start command, then checks the server answers and can save data.
set -euo pipefail
ZIP="$(realpath "$1")"
WORK="$(mktemp -d)"
chmod 777 "$WORK"
cp "$ZIP" "$WORK/notes-server.zip"
chmod 644 "$WORK/notes-server.zip"
IMAGE=$(node -e "console.log(require('fs').readFileSync('docker-compose.hexos.yml','utf8').match(/notes-server:\n    image: (\S+)/)[1])")
SCRIPT=$(node -e "
  const y = require('fs').readFileSync('docker-compose.hexos.yml', 'utf8');
  const b = y.split('    command:\n      - |\n')[1].split('\n  tailscale:')[0];
  process.stdout.write(b.split('\n').map((l) => l.replace(/^ {8}/, '')).join('\n').replace(/\\\$\\\$/g, '\$'));
")
echo "Image: $IMAGE"
docker run -d --name notes-smoke --user 568:568 \
  -e APP_FOLDER=/data -e DATA_DIR=/data/server-data -e PORT=8080 -e NODE_ENV=production \
  -p 8080:8080 -v "$WORK:/data" -w /data --entrypoint /bin/sh "$IMAGE" -c "$SCRIPT"
ok=""
for i in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8080/api/health; then ok=1; break; fi
  sleep 2
done
echo
docker logs notes-smoke
[ -n "$ok" ] || { echo "Server did not answer"; exit 1; }
# Creating the admin writes to the database, so this proves the database driver works in this image.
curl -fsS -X POST http://127.0.0.1:8080/api/auth/register -H 'content-type: application/json' \
  -d '{"username":"smoke","password":"password123"}' | grep -q '"isAdmin":true'
docker rm -f notes-smoke >/dev/null
ls -la "$WORK" "$WORK/server-data"
echo "Smoke test passed"
