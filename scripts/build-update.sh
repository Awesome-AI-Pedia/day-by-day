#!/bin/bash
# Run from the checkout on the release Mac. Never put the private key in this repository.
set -euo pipefail
cd "$(dirname "$0")/.."
export TAURI_SIGNING_PRIVATE_KEY="${TAURI_SIGNING_PRIVATE_KEY:-$HOME/.tauri/xinji-updater.key}"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
npm run build -- --target universal-apple-darwin --config '{"bundle":{"createUpdaterArtifacts":true}}'
bundle=src-tauri/target/universal-apple-darwin/release/bundle/macos
mkdir -p dist
cp "$bundle/心迹.app.tar.gz" dist/Xinji.app.tar.gz
cp "$bundle/心迹.app.tar.gz.sig" dist/Xinji.app.tar.gz.sig
node --input-type=module <<'JS'
import {readFileSync,writeFileSync} from 'node:fs';
const {version}=JSON.parse(readFileSync('src-tauri/tauri.conf.json'));
const asset={
  signature:readFileSync('dist/Xinji.app.tar.gz.sig','utf8').trim(),
  url:'https://github.com/Awesome-AI-Pedia/day-by-day/releases/download/v'+version+'/Xinji.app.tar.gz'
};
const comment=Buffer.from(asset.signature,'base64').toString('utf8').split('\n').find(line=>line.startsWith('trusted comment:'));
if(!comment?.split('\t').includes('version:'+version)) throw Error('更新签名缺少匹配的版本号');
writeFileSync('dist/latest.json',JSON.stringify({
  version,pub_date:new Date().toISOString(),
  platforms:{'darwin-aarch64':asset,'darwin-x86_64':asset}
},null,2)+'\n');
JS
