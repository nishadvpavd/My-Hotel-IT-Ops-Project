#!/usr/bin/env bash
# Builds the Windows test copy: a zip with the application, sample data and Node.js. Nothing has to be installed.
# Usage: scripts/windows-test-copy.sh <output.zip>
set -euo pipefail
out=$(realpath -m "${1:?Give the name of the zip file}")
root=$(cd "$(dirname "$0")/.." && pwd)
node_version=v22.24.0
node_sha256=f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825    # win-x64/node.exe in the release's SHASUMS256.txt

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
copy="$work/IT-Ops-Console-Test"
mkdir -p "$copy/app" "$copy/node"
cp -r "$root/src" "$root/public" "$root/package.json" "$root/package-lock.json" "$copy/app/"
rm -f "$copy/app/src/worker.js"                 # only for Cloudflare
version() { node -p "require('$root/node_modules/$1/package.json').version"; }
(cd "$copy/app" && npm pkg delete devDependencies && npm install --silent --ignore-scripts --no-audit --no-fund \
  "@electric-sql/pglite@$(version @electric-sql/pglite)" "@electric-sql/pglite-socket@$(version @electric-sql/pglite-socket)" "selfsigned@$(version selfsigned)")
find "$copy/app/node_modules" -name '*.map' -delete
curl -fsSL "https://nodejs.org/dist/$node_version/win-x64/node.exe" -o "$copy/node/node.exe"
echo "$node_sha256  $copy/node/node.exe" | sha256sum -c -
curl -fsSL "https://raw.githubusercontent.com/nodejs/node/$node_version/LICENSE" -o "$copy/node/LICENSE.txt"
sed 's/$/\r/' > "$copy/Start.cmd" <<'CMD'
@echo off
title IT Operations Console - test copy
cd /d "%~dp0"
if not exist "node\node.exe" (
  echo Please extract the whole zip file first, then open Start again.
  pause
  exit /b 1
)
"node\node.exe" "app\src\cli\demo.js" %*
if "%~1"=="" pause
CMD
sed 's/$/\r/' > "$copy/Start for agents on this network.cmd" <<'CMD'
@echo off
title IT Operations Console - test copy, open to agents on this network
cd /d "%~dp0"
if not exist "node\node.exe" (
  echo Please extract the whole zip file first, then open Start again.
  pause
  exit /b 1
)
"node\node.exe" "app\src\cli\demo.js" --network %*
if "%~1"=="" pause
CMD
sed 's/$/\r/' > "$copy/email.txt" <<'TXT'
# Optional: lets this test copy send real alert emails. READ ME explains it. Remove the # in front of the three lines and fill them in.
# The token is like a password. Do not send this file to anyone after you fill it in.
#ALERT_EMAIL_FROM=alerts@your-domain.com
#CLOUDFLARE_ACCOUNT_ID=
#CLOUDFLARE_EMAIL_TOKEN=
TXT
sed 's/$/\r/' > "$copy/READ ME.txt" <<'TXT'
IT Operations Console - test copy

1. Extract the whole zip file to a folder.
2. Open Start. If Windows shows "Windows protected your PC", choose More info, then Run anyway.
3. Your browser opens the console. Keep the black window open while you test.

Sign in with:
  Hotel chain:       organisation ID SEAVIEW    user ID admin
  Standalone hotel:  organisation ID PALM       user ID admin
  Read only:         organisation ID SEAVIEW    user ID viewer
  Add more hotels:   organisation ID (empty)    user ID platform
  Password for all:  try-the-console

To test monitoring agents on other PCs in the same network:
  Open "Start for agents on this network" instead of Start. The black window shows the address
  and fingerprint for the agent.
  If Windows asks about the firewall, allow private networks only.
  In the console, open Agent keys and create a key for a branch.
  On the other PC, open itops-agent.exe, type the address and the key, and continue only if it shows the same fingerprint.
  That PC then shows under Monitored devices.
  If it cannot connect, check that Windows Firewall on this PC allows port 8081 on private networks.
  Other PCs can only send reports, which are encrypted on the way. They cannot open the console.

Alert emails:
  In the console, open Alert settings, choose Edit for a hotel, and enter addresses and rules.
  The test copy sends no emails. It lists what it would have sent, a minute or two later.
  To send real ones, fill in email.txt with a sender address and a token from Cloudflare Email Service, and start again.
  The sample hotels have made-up problems, so enter only your own address.

The hotels and devices are made up. What you enter stays on this PC, in the "data" folder.
It works only on this PC and its passwords are printed here, so do not keep real hotel records in it.
To start again, close the black window and delete the "data" folder.
TXT
rm -f "$out"; mkdir -p "$(dirname "$out")"
(cd "$work" && zip -qr -9 "$out" IT-Ops-Console-Test)
ls -lh "$out"
