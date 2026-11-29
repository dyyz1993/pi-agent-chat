#!/bin/bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="${PROJECT_ROOT}/dist-server"

echo "🔧 Building server..."
rm -rf "${DIST_DIR}"
mkdir -p "${DIST_DIR}"

# esbuild banner: ESM __dirname polyfill
BANNER='import{fileURLToPath as _f2p}from"node:url";import{dirname as _dn}from"node:path";globalThis.__filename=_f2p(import.meta.url);globalThis.__dirname=_dn(globalThis.__filename);'

npx esbuild "${PROJECT_ROOT}/src/server.ts" \
  --bundle \
  --platform=node \
  --format=esm \
  --tree-shaking=false \
  --outfile="${DIST_DIR}/server.js" \
  --banner:js="${BANNER}" \
  --external:@modelcontextprotocol/sdk \
  --external:@dyyz1993/rpc-core \
  --external:ws \
  --external:@earendil-works/pi-coding-agent

echo "🔧 Building frontend..."
cd "${PROJECT_ROOT}" && npx vite build

echo "✅ Build complete! Output: ${DIST_DIR}/"
ls -lh "${DIST_DIR}/"
