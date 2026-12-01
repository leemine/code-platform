#!/bin/sh
set -eu
cd "$(dirname "$0")"
npm --prefix orchestrator ci --no-audit --no-fund
npm --prefix orchestrator run build
cp orchestrator/node_modules/zod/LICENSE orchestrator/dist/zod.LICENSE
node frontend/build.mjs
