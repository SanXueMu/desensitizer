#!/usr/bin/env node
/**
 * tools/keys.js —— 签名密钥管理（v4.0）
 *
 * 命令：
 *   node tools/keys.js init          首次生成密钥对（私钥存本地，公钥用于编译进 Tauri）
 *   node tools/keys.js show          显示公钥（JWK，待编译进 Rust 壳）
 *   node tools/keys.js sync          从私钥推导公钥，并自动写入 signature.rs（CI 必跑）
 *
 * 安全约定：
 *   - 私钥（private.jwk）**绝不进仓库**，已在 .gitignore
 *   - 生产环境私钥存 GitLab CI Variable（MANIFEST_SIGNING_KEY），不要用本地文件
 *   - 公钥烧进 Tauri 二进制，前端拿不到、改不了
 *
 * 为什么需要 sync：
 *   signature.rs 里的公钥是**编译期烧入**的常量。CI 环境用 MANIFEST_SIGNING_KEY
 *   变量里的私钥签名，如果 signature.rs 里还是别的公钥，客户端验签必失败，
 *   而且失败得很隐蔽（客户端只说"更新校验失败"，看不出是公钥不匹配）。
 *   所以 CI 流程必须是：注入私钥 → sync 公钥进 signature.rs → 再编译壳。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const KEYDIR = path.join(ROOT, '.keys');
const PRIV = path.join(KEYDIR, 'private.jwk');
const PUB = path.join(KEYDIR, 'public.jwk');
const SIG_RS = path.join(ROOT, 'shell', 'src-tauri', 'src', 'signature.rs');

function ensureDir() {
  fs.mkdirSync(KEYDIR, { recursive: true, mode: 0o700 });
}

function init() {
  ensureDir();
  if (fs.existsSync(PRIV)) {
    console.log('私钥已存在：' + PRIV);
    console.log('如需重新生成请先手动删除（注意：旧版客户端将无法验证新签名）');
    return;
  }
  const pair = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'jwk' },
    privateKeyEncoding: { type: 'pkcs8', format: 'jwk' },
  });
  fs.writeFileSync(PRIV, JSON.stringify(pair.privateKey, null, 2), { mode: 0o600 });
  fs.writeFileSync(PUB, JSON.stringify(pair.publicKey, null, 2));
  console.log('已生成 ECDSA P-256 密钥对：');
  console.log('  私钥（保密，勿提交）：' + PRIV);
  console.log('  公钥（编译进壳）：    ' + PUB);
  console.log('');
  console.log('下一步：node src/tools/keys.js sync   ← 自动把公钥写进 signature.rs');
}

/**
 * 读私钥：优先 CI 变量 MANIFEST_SIGNING_KEY，其次本地 .keys/private.jwk
 * @returns {crypto.KeyObject|null}
 */
function loadPrivateKey() {
  const env = process.env.MANIFEST_SIGNING_KEY;
  if (env) {
    try {
      return crypto.createPrivateKey({ key: JSON.parse(env), format: 'jwk' });
    } catch (e) {
      throw new Error('MANIFEST_SIGNING_KEY 解析失败：' + e.message);
    }
  }
  if (fs.existsSync(PRIV)) {
    return crypto.createPrivateKey({ key: JSON.parse(fs.readFileSync(PRIV, 'utf8')), format: 'jwk' });
  }
  return null;
}

function showPub() {
  if (!fs.existsSync(PUB)) {
    console.error('公钥不存在，先跑 node tools/keys.js init');
    process.exit(1);
  }
  const jwk = JSON.parse(fs.readFileSync(PUB, 'utf8'));
  console.log('公钥（ECDSA P-256，JWK）：');
  console.log(JSON.stringify(jwk, null, 2));
  console.log('');
  console.log('Rust 常量形式：');
  console.log('  const PUB_X: &str = "' + jwk.x + '";');
  console.log('  const PUB_Y: &str = "' + jwk.y + '";');
}

/**
 * 从私钥推导公钥，并写入 signature.rs 的 PUB_X_B64URL / PUB_Y_B64URL 常量。
 *
 * 幂等：公钥已经是目标值就不改文件，避免无谓的 mtime 变化触发 cargo 重编译。
 */
function sync() {
  const priv = loadPrivateKey();
  if (!priv) {
    console.error('找不到私钥：请设置 MANIFEST_SIGNING_KEY，或先跑 node src/tools/keys.js init');
    process.exit(1);
  }
  if (!fs.existsSync(SIG_RS)) {
    console.error('找不到 ' + SIG_RS);
    process.exit(1);
  }

  // 从私钥推导公钥（JWK 形式，x/y 是 base64url）
  const pubJwk = crypto.createPublicKey(priv).export({ type: 'spki', format: 'jwk' });
  const { x, y } = pubJwk;

  if (!x || !y) {
    console.error('公钥导出异常：x/y 为空');
    process.exit(1);
  }

  // 同时刷新 .keys/public.jwk，供本地查看
  ensureDir();
  fs.writeFileSync(PUB, JSON.stringify(pubJwk, null, 2));

  const src = fs.readFileSync(SIG_RS, 'utf8');
  const reX = /(PUB_X_B64URL:\s*&str\s*=\s*")[^"]*(")/;
  const reY = /(PUB_Y_B64URL:\s*&str\s*=\s*")[^"]*(")/;

  if (!reX.test(src) || !reY.test(src)) {
    console.error('signature.rs 里没找到 PUB_X_B64URL / PUB_Y_B64URL 常量，请检查文件格式');
    process.exit(1);
  }

  const next = src.replace(reX, '$1' + x + '$2').replace(reY, '$1' + y + '$2');

  if (next === src) {
    console.log('公钥已是最新，无需修改 signature.rs');
    console.log('  X: ' + x);
    console.log('  Y: ' + y);
    return;
  }

  fs.writeFileSync(SIG_RS, next, 'utf8');
  console.log('✅ 已把公钥写入 signature.rs（编译期烧入）');
  console.log('  X: ' + x);
  console.log('  Y: ' + y);
}

const cmd = process.argv[2] || 'show';
if (cmd === 'init') init();
else if (cmd === 'show') showPub();
else if (cmd === 'sync') sync();
else {
  console.log('用法：node tools/keys.js [init|show|sync]');
  process.exit(1);
}
