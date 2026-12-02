#!/usr/bin/env node
/**
 * test/update-chain.js —— 4.0 更新链路测试（签名 / 验签 / 篡改检测）
 *
 * 全部用本地生成的临时密钥与临时文件，不联网、不依赖真实 GitLab。
 *
 * 覆盖：
 *   A. 密钥生成：ECDSA P-256 可用
 *   B. 签名：对 manifest 原始字节签名
 *   C. 验签：正确签名通过
 *   D. 篡改检测：改一个字节，验签失败
 *   E. 载荷哈希：SHA-256 与 size 校验
 *   F. 版本比较：新版本才更新，降级拒绝
 *
 * 跑法：node test/update-chain.js
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function eq(name, actual, expected) {
  ok(name + ' = ' + JSON.stringify(expected), actual === expected, '实际 ' + JSON.stringify(actual));
}

/** 版本比较：a > b 返回 1，相等 0，小于 -1。只认 x.y.z 数字段 */
function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

console.log('== A. 密钥生成 ==');
const pair = crypto.generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  publicKeyEncoding: { type: 'spki', format: 'jwk' },
  privateKeyEncoding: { type: 'pkcs8', format: 'jwk' },
});
ok('生成 P-256 密钥对', !!pair.publicKey.x && !!pair.privateKey.d);
eq('曲线为 P-256', pair.publicKey.crv, 'P-256');

const priv = crypto.createPrivateKey({ key: pair.privateKey, format: 'jwk' });
const pub = crypto.createPublicKey({ key: pair.publicKey, format: 'jwk' });

console.log('== B. 签名 ==');
const manifest = {
  version: '4.0.0',
  date: '2026-12-01',
  payload: { file: 'desensitizer/4.0.0/脱敏工具.html', sha256: 'a'.repeat(64), size: 474137 },
};
const rawBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
const sig = crypto.sign('sha256', rawBytes, { key: priv, dsaEncoding: 'der' });
ok('签名非空', sig.length > 0, sig.length + ' 字节');
ok('DER 格式（首字节 0x30）', sig[0] === 0x30, '0x' + sig[0].toString(16));

console.log('== C. 验签通过 ==');
ok('正确签名验签成功', crypto.verify('sha256', rawBytes, { key: pub, dsaEncoding: 'der' }, sig));

console.log('== D. 篡改检测 ==');
{
  // 改一个字节
  const tampered = Buffer.from(rawBytes);
  tampered[0] = (tampered[0] + 1) & 0xff;
  ok('改首字节 → 验签失败', !crypto.verify('sha256', tampered, { key: pub, dsaEncoding: 'der' }, sig));

  // 改版本号（模拟中间人把 4.0.0 篡改成 9.9.9）
  const evil = Buffer.from(rawBytes.toString('utf8').replace('4.0.0', '9.9.9'), 'utf8');
  ok('改版本号 → 验签失败', !crypto.verify('sha256', evil, { key: pub, dsaEncoding: 'der' }, sig));

  // 改载荷哈希（模拟替换成恶意载荷）
  const evil2 = Buffer.from(rawBytes.toString('utf8').replace('a'.repeat(64), 'b'.repeat(64)), 'utf8');
  ok('改载荷哈希 → 验签失败', !crypto.verify('sha256', evil2, { key: pub, dsaEncoding: 'der' }, sig));

  // 签名本身被改
  const badSig = Buffer.from(sig);
  badSig[badSig.length - 1] = (badSig[badSig.length - 1] + 1) & 0xff;
  ok('改签名 → 验签失败', !crypto.verify('sha256', rawBytes, { key: pub, dsaEncoding: 'der' }, badSig));
}

console.log('== E. 载荷哈希校验 ==');
{
  const payload = Buffer.from('<html>脱敏工具载荷</html>', 'utf8');
  const sum = crypto.createHash('sha256').update(payload).digest('hex');
  eq('SHA-256 长度', sum.length, 64);
  ok('同内容哈希一致',
    crypto.createHash('sha256').update(payload).digest('hex') === sum);
  const altered = Buffer.from('<html>脱敏工具载荷!</html>', 'utf8');
  ok('改内容 → 哈希不同',
    crypto.createHash('sha256').update(altered).digest('hex') !== sum);
  eq('size 校验', payload.length, Buffer.byteLength('<html>脱敏工具载荷</html>', 'utf8'));
}

console.log('== F. 版本比较 ==');
eq('4.0.0 > 3.8.0', cmpVersion('4.0.0', '3.8.0'), 1);
eq('3.8.0 < 4.0.0', cmpVersion('3.8.0', '4.0.0'), -1);
eq('4.0.0 = 4.0.0', cmpVersion('4.0.0', '4.0.0'), 0);
eq('4.0.10 > 4.0.9', cmpVersion('4.0.10', '4.0.9'), 1);
eq('4.1.0 > 4.0.99', cmpVersion('4.1.0', '4.0.99'), 1);
{
  // 降级攻击：manifest 版本低于本地 → 不更新
  const local = '4.1.0';
  const remote = '4.0.0';
  ok('降级拒绝（远端更旧不更新）', cmpVersion(remote, local) <= 0);
  ok('升级接受（远端更新才更新）', cmpVersion('4.2.0', local) > 0);
}

console.log('== G. 真实产物校验（若已构建） ==');
{
  const DIST = path.join(__dirname, '..', '..', 'dist');
  const mp = path.join(DIST, 'releases', 'manifest.json');
  const sp = path.join(DIST, 'releases', 'manifest.sig');
  if (fs.existsSync(mp) && fs.existsSync(sp)) {
    const mraw = fs.readFileSync(mp);
    const m = JSON.parse(mraw.toString('utf8'));
    ok('manifest 有版本号', /^\d+\.\d+\.\d+$/.test(m.version), m.version);
    ok('manifest 有载荷信息', !!(m.payload && m.payload.sha256 && m.payload.size));
    eq('payload.sha256 长度', m.payload.sha256.length, 64);

    // 用公钥文件验签（key 目录存在时）
    const pubPath = path.join(DIST, '..', '.keys', 'public.jwk');
    const privPath = path.join(DIST, '..', '.keys', 'private.jwk');
    if (fs.existsSync(pubPath) && fs.existsSync(privPath)) {
      const p = crypto.createPublicKey({
        key: JSON.parse(fs.readFileSync(pubPath, 'utf8')), format: 'jwk',
      });
      const sigHex = fs.readFileSync(sp, 'utf8').trim();
      const sigBuf = Buffer.from(sigHex, 'hex');
      ok('真实 manifest.sig 验签通过',
        crypto.verify('sha256', mraw, { key: p, dsaEncoding: 'der' }, sigBuf));
    } else {
      console.log('  （跳过：没有 .keys，未生成签名密钥）');
    }
  } else {
    console.log('  （跳过：还没跑 node build.js --all）');
  }
}

// ================================================================
console.log('== H. 部署配置一致性（防 CI 回归） ==');
{
  const ROOT = path.join(__dirname, '..', '..');
  const fsx = require('fs');

  // H1. 更新源与发布脚本必须产出同一种格式
  //     浏览器启动器读 manifest.js，Tauri 桌面版读 manifest.json —— 两个都得生成。
  //     这里静态检查 build.js 里两种都写了，防止以后有人只删一种。
  const buildSrc = fsx.readFileSync(path.join(ROOT, 'src', 'build.js'), 'utf8');
  ok('build.js 生成 manifest.json', buildSrc.indexOf("'manifest.json'") >= 0);
  ok('build.js 生成 manifest.js', buildSrc.indexOf("'manifest.js'") >= 0);
  ok('manifest.js 用 DESK_UPDATE_MANIFEST 变量',
    buildSrc.indexOf('DESK_UPDATE_MANIFEST') >= 0);

  // H2. 浏览器启动器确实读这个变量名（两边必须对上）
  const launcher = fsx.readFileSync(path.join(ROOT, 'src', '双击启动.html'), 'utf8');
  ok('启动器读 DESK_UPDATE_MANIFEST',
    launcher.indexOf('DESK_UPDATE_MANIFEST') >= 0);

  // H3. CI 必须在编译原生包之前同步公钥
  //     这是踩过的坑：signature.rs 的公钥编译期烧死，不同步就会客户端验签失败，
  //     而且报错完全看不出原因。检查 before_script 里有 keys.js sync。
  const ciPath = path.join(ROOT, '.gitlab-ci.yml');
  if (fsx.existsSync(ciPath)) {
    const ci = fsx.readFileSync(ciPath, 'utf8');
    ok('GitLab CI 同步公钥', ci.indexOf('keys.js sync') >= 0);
    ok('GitLab CI 同步载荷', ci.indexOf('sync-payload.js') >= 0);
    // 公钥同步必须出现在 build-macos / build-windows 的 before_script 里
    const beforeCount = (ci.match(/keys\.js sync/g) || []).length;
    ok('公钥同步覆盖多个 job', beforeCount >= 2, '出现 ' + beforeCount + ' 次');
  } else {
    console.log('  （跳过：没有 .gitlab-ci.yml）');
  }

  // H4. GitHub Actions 的 secrets 不能写在 if 里（GitHub 会直接报错不跑）
  const ghPath = path.join(ROOT, '.github', 'workflows', 'build-windows.yml');
  if (fsx.existsSync(ghPath)) {
    const gh = fsx.readFileSync(ghPath, 'utf8');
    ok('GitHub workflow 不把 secrets 放进 if',
      !/if:\s*\$\{\{\s*secrets\./.test(gh));
    ok('GitHub workflow 先构建载荷', gh.indexOf('node src/build.js') >= 0);
    ok('GitHub workflow 同步载荷', gh.indexOf('node shell/sync-payload.js') >= 0);
    ok('GitHub workflow 显式指定 nsis', gh.indexOf('--bundles nsis') >= 0);
  } else {
    console.log('  （跳过：没有 GitHub workflow）');
  }

  // H5. 私钥绝不能在版本控制里
  const gi = fsx.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  ok('.gitignore 排除 .keys', /^\.keys\//m.test(gi));
  ok('.gitignore 排除 .tools', /^\.tools\//m.test(gi));

  // H6. keys.js 必须支持 sync 命令（CI 依赖它）
  const keysSrc = fsx.readFileSync(path.join(ROOT, 'src', 'tools', 'keys.js'), 'utf8');
  ok('keys.js 有 sync 命令', keysSrc.indexOf("cmd === 'sync'") >= 0);
  ok('keys.js sync 能用 CI 变量', keysSrc.indexOf('MANIFEST_SIGNING_KEY') >= 0);
}

console.log('');
console.log('通过 ' + pass + ' / ' + (pass + fail) + '，失败 ' + fail);
if (fail) process.exitCode = 1;