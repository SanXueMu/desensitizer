#!/usr/bin/env node
/**
 * tools/sign-manifest.js —— 给 manifest.json 做 ECDSA P-256 签名（v4.0）
 *
 *   node tools/sign-manifest.js                    用 .keys/private.jwk 签
 *   MANIFEST_SIGNING_KEY='<jwk-json>' node ...     用环境变量里的私钥签（CI 用）
 *
 * 产物：
 *   dist/releases/manifest.json      原始清单（可被篡改，不信任它本身）
 *   dist/releases/manifest.sig       对 manifest.json **原始字节**的签名
 *
 * 客户端验证流程（三平台一致）：
 *   1. 下载 manifest.json 与 manifest.sig
 *   2. 用内置公钥验签 sig 是否匹配 manifest.json 的原始字节
 *   3. 验签通过后，才信任 manifest 里的 version / payload.sha256
 *   4. 下载载荷，校验 SHA-256 与 size
 *
 * 注意：签的是 **文件原始字节**，不是解析后再序列化的 JSON——
 * 否则空格/键序差异会导致客户端验签失败。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SRC = path.join(__dirname, '..');
const PROJECT = path.join(SRC, '..');
const DIST = path.join(PROJECT, 'dist');
const REL = path.join(DIST, 'releases');
const MANIFEST = path.join(REL, 'manifest.json');
const SIG = path.join(REL, 'manifest.sig');

function loadPrivateKey() {
  const env = process.env.MANIFEST_SIGNING_KEY;
  if (env) {
    try {
      return crypto.createPrivateKey({ key: JSON.parse(env), format: 'jwk' });
    } catch (e) {
      throw new Error('MANIFEST_SIGNING_KEY 解析失败：' + e.message);
    }
  }
  const file = path.join(PROJECT, '.keys', 'private.jwk');
  if (!fs.existsSync(file)) {
    throw new Error('找不到私钥：' + file + '\n先跑 node tools/keys.js init，或设置 MANIFEST_SIGNING_KEY');
  }
  const jwk = JSON.parse(fs.readFileSync(file, 'utf8'));
  return crypto.createPrivateKey({ key: jwk, format: 'jwk' });
}

if (!fs.existsSync(MANIFEST)) {
  console.error('找不到 ' + MANIFEST + '，先跑 node build.js --all');
  process.exit(1);
}

const key = loadPrivateKey();
const raw = fs.readFileSync(MANIFEST);   // 原始字节，不做任何解析

// ECDSA P-256 + SHA-256，输出 DER 签名
const der = crypto.sign('sha256', raw, { key: key, dsaEncoding: 'der' });

// 同时存一份 hex，方便跨语言客户端（Rust）解析
fs.writeFileSync(SIG, der.toString('hex') + '\n', 'utf8');

const manifest = JSON.parse(raw.toString('utf8'));
console.log('已签名：' + 'dist/releases/manifest.json');
console.log('  版本：' + manifest.version);
console.log('  载荷 SHA256：' + manifest.payload.sha256);
console.log('  签名（DER-hex，' + der.length + ' 字节）：');
console.log('  ' + der.toString('hex'));
console.log('');
console.log('产物：dist/releases/manifest.sig');
console.log('上传清单：manifest.json + manifest.sig + versions/<ver>/脱敏工具.html');
