#!/usr/bin/env node
/**
 * shell/sync-payload.js —— 把构建产物同步进 Tauri 壳（v4.0）
 *
 *   node shell/sync-payload.js
 *
 * 做两件事：
 *   1. dist/脱敏工具v4.0.html → shell/src-tauri/resources/payload.html
 *      （Rust 用 include_str! 内嵌，保证离线首次可用）
 *   2. 从 .keys/public.jwk 生成 src/pubkey.rs 的公钥常量（若 keys 存在）
 *
 * 为什么载荷要"内嵌"而不是运行时读外部文件：
 *   安装包必须自带一份可用版本——用户第一次打开时可能没有网络，
 *   或者 GitLab 暂时不可达。内嵌 = 永远有兜底。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SHELL = __dirname;
const PROJECT = path.join(SHELL, '..');
const DIST = path.join(PROJECT, 'dist');

const versionJson = JSON.parse(fs.readFileSync(path.join(PROJECT, 'src', 'version.json'), 'utf8'));
const short = 'v' + versionJson.version.replace(/\.0$/, '');
const srcHtml = path.join(DIST, '脱敏工具' + short + '.html');

if (!fs.existsSync(srcHtml)) {
  console.error('找不到 ' + srcHtml);
  console.error('先跑：node src/build.js');
  process.exit(1);
}

const resources = path.join(SHELL, 'src-tauri', 'resources');
fs.mkdirSync(resources, { recursive: true });
const dst = path.join(resources, 'payload.html');
fs.copyFileSync(srcHtml, dst);

const size = fs.statSync(dst).size;
console.log('载荷已同步：');
console.log('  ' + path.relative(PROJECT, srcHtml) + ' → ' + path.relative(PROJECT, dst));
console.log('  ' + (size / 1024).toFixed(0) + ' KB');
console.log('  版本：' + versionJson.version);

// 公钥：从 .keys/public.jwk 生成 Rust 常量
const pubPath = path.join(PROJECT, '.keys', 'public.jwk');
const sigRs = path.join(SHELL, 'src-tauri', 'src', 'signature.rs');
if (fs.existsSync(pubPath)) {
  const jwk = JSON.parse(fs.readFileSync(pubPath, 'utf8'));
  let rs = fs.readFileSync(sigRs, 'utf8');
  const before = rs;
  rs = rs.replace(/const PUB_X_B64URL: &str = "[^"]*";/, 'const PUB_X_B64URL: &str = "' + jwk.x + '";');
  rs = rs.replace(/const PUB_Y_B64URL: &str = "[^"]*";/, 'const PUB_Y_B64URL: &str = "' + jwk.y + '";');
  if (rs !== before) {
    fs.writeFileSync(sigRs, rs);
    console.log('  公钥已写入 signature.rs（x/y 各 ' + jwk.x.length + ' 字符）');
  }
} else {
  console.log('  ⚠ 没有 .keys/public.jwk——signature.rs 里的公钥不会被更新');
  console.log('    先跑：node src/tools/keys.js init');
}
