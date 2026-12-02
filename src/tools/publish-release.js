#!/usr/bin/env node
/**
 * publish-release.js —— 生成「待发布目录」，供上传到 nginx 分发服务器
 *
 * 用法（在项目根目录执行）：
 *   node src/build.js --all                      # 1. 构建全部产物 + manifest
 *   node shell/sync-payload.js                   # 2. 同步载荷进 Tauri 壳
 *   node src/tools/sign-manifest.js              # 3. 签名 manifest
 *   node src/tools/publish-release.js            # 4. 生成本次发布目录  ← 本脚本
 *   rsync -av dist/publish/ user@nginx:/path/    # 5. 上传（命令见脚本输出）
 *
 * 设计原则：
 *   - 纯本地，不联网，不碰任何凭据。上传动作由人明确执行。
 *   - 生成的目录结构与 nginx 站点根目录一一对应，直接 rsync 覆盖即可。
 *   - 历史版本按 releases/<version>/ 保留，方便回滚。
 *
 * 目录结构（dist/publish/）：
 *   manifest.json          ← 桌面版读（no-store，不缓存）
 *   manifest.sig           ← ECDSA P-256 签名（DER hex）
 *   manifest.js            ← 浏览器启动器读（<script src> 注入）
 *   脱敏工具.html           ← 最新载荷（浏览器版直载）
 *   分发包/脱敏工具v4.0.zip  ← 鸿蒙/无壳场景
 *   安装包/Desensitizer_<ver>_x64-setup.exe ← Windows（从 GitHub Release 下载后放进来）
 *   安装包/脱敏工具-<ver>.app.zip        ← macOS
 *   releases/<ver>/        ← 本版本全部文件的快照（回滚用）
 */

'use strict';
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..');
const PROJECT = path.join(SRC, '..');
const DIST = path.join(PROJECT, 'dist');
const OUT = path.join(DIST, 'publish');

const VER = JSON.parse(fs.readFileSync(path.join(SRC, 'version.json'), 'utf8'));
const VERSION = VER.version;

function exists(p) { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }
function mkdirp(d) { fs.mkdirSync(d, { recursive: true }); }
function copy(src, dst) {
  mkdirp(path.dirname(dst));
  fs.copyFileSync(src, dst);
  return fs.statSync(dst).size;
}
function fmt(n) { return n > 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB'; }

function main() {
  const manifestPath = path.join(DIST, 'releases', 'manifest.json');
  const sigPath = path.join(DIST, 'releases', 'manifest.sig');

  if (!exists(manifestPath)) {
    console.error('❌ 缺 dist/releases/manifest.json，先执行：node src/build.js --all');
    process.exit(1);
  }
  if (!exists(sigPath)) {
    console.error('❌ 缺 dist/releases/manifest.sig，先执行：node src/tools/sign-manifest.js');
    process.exit(1);
  }

  // manifest.sig 必须是刚签的：若比 manifest.json 旧，说明改了 manifest 没重签
  if (fs.statSync(sigPath).mtimeMs < fs.statSync(manifestPath).mtimeMs) {
    console.error('❌ manifest.sig 比 manifest.json 旧，签名已失效。重新执行：node src/tools/sign-manifest.js');
    process.exit(1);
  }

  console.log('生成发布目录：' + path.relative(PROJECT, OUT));
  console.log('版本：' + VERSION);
  console.log('');

  const snap = path.join(OUT, VERSION);
  const items = [];

  // 必需：manifest 三件套
  items.push(['manifest.json', copy(manifestPath, path.join(OUT, 'manifest.json'))]);
  items.push(['manifest.sig', copy(sigPath, path.join(OUT, 'manifest.sig'))]);
  const jsPath = path.join(DIST, 'releases', 'manifest.js');
  if (exists(jsPath)) items.push(['manifest.js', copy(jsPath, path.join(OUT, 'manifest.js'))]);
  else console.warn('⚠ 缺 manifest.js，浏览器启动器将收不到更新（build.js 应生成）');

  // 必需：载荷（发布目录里固定叫「脱敏工具.html」，manifest.payload.file 指向它）
  const htmlName = '脱敏工具v' + VERSION.replace(/\.0$/, '') + '.html';
  const htmlPath = path.join(DIST, htmlName);
  if (exists(htmlPath)) {
    items.push(['脱敏工具.html', copy(htmlPath, path.join(OUT, '脱敏工具.html'))]);
  } else {
    console.error('❌ 缺载荷 ' + htmlName);
    process.exit(1);
  }

  // 可选：分发包（鸿蒙）
  const zipPath = path.join(DIST, '分发包', '脱敏工具v' + VERSION.replace(/\.0$/, '') + '.zip');
  if (exists(zipPath)) items.push(['分发包/' + path.basename(zipPath), copy(zipPath, path.join(OUT, '分发包', path.basename(zipPath)))]);

  // 可选：安装包（已存在的才收，没有就提示）
  const installDir = path.join(DIST, '安装包');
  if (fs.existsSync(installDir)) {
    for (const f of fs.readdirSync(installDir)) {
      if (!/\.(exe|zip|dmg)$/i.test(f)) continue;
      const s = copy(path.join(installDir, f), path.join(OUT, '安装包', f));
      items.push(['安装包/' + f, s]);
    }
  }
  const appDir = path.join(DIST, '脱敏工具-' + VERSION + '.app');
  if (fs.existsSync(appDir)) {
    console.log('ℹ 检测到 ' + path.basename(appDir) + '，请 zip 成 Desensitizer-' + VERSION + '-macos.zip 放到 dist/安装包/ 再重跑');
  }

  // 快照到 releases/<ver>/
  for (const [rel] of items) {
    copy(path.join(OUT, rel), path.join(snap, rel));
  }

  console.log('文件清单：');
  for (const [rel, size] of items) console.log('  ' + fmt(size).padStart(9) + '  ' + rel);
  console.log('');
  console.log('快照：' + VERSION + '/');
  console.log('');
  console.log('下一步（把整个目录上传到 nginx 站点根）：');
  console.log('  rsync -av dist/publish/ <user>@<nginx>:/<站点根>/');
  console.log('  或');
  console.log('  scp -r dist/publish/* <user>@<nginx>:/<站点根>/');
  console.log('');
  console.log('上传后验证（必须全过）：');
  console.log('  curl -I https://<域名>/manifest.json     → 200 + Access-Control-Allow-Origin: * + Cache-Control: no-store');
  console.log('  curl -I https://<域名>/manifest.sig     → 200 + Content-Type: application/octet-stream');
  console.log('  curl -s https://<域名>/manifest.json | head -c 200');
}

main();
