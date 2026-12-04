#!/usr/bin/env node
/**
 * build.js —— 构建入口（v4.0 统一）
 *
 * 版本号唯一来源：src/version.json（不再从 index.html 标题解析）
 * 产物统一输出：desensitizer/dist/
 *
 *   node build.js                → dist/脱敏工具v4.0.html（单文件，鸿蒙用）
 *   node build.js --pkg          → 上面 + dist/分发包/脱敏工具v4.0.zip（鸿蒙用，含启动器）
 *   node build.js --manifest     → 上面 + dist/releases/manifest.json + sha256（发版用）
 *   node build.js --all          → 全部
 *
 * 只做一件事：把 index.html 引用的 CSS 与全部脚本内联成一个 HTML。
 * 产物不允许残留任何外部 src/href，否则「单文件」不成立。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = __dirname;                       // src/
const PROJECT = path.join(ROOT, '..');        // desensitizer/
const DIST = path.join(PROJECT, 'dist');      // 统一产物目录
const read = function (p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); };

/** 版本元数据（唯一来源） */
function versionInfo() {
  const raw = JSON.parse(read('version.json'));
  const v = String(raw.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error('version.json 的 version 必须是 x.y.z：' + v);
  return {
    version: v,
    short: 'v' + v.replace(/\.0$/, ''),      // 4.0.0 → v4.0
    date: raw.date || new Date().toISOString().slice(0, 10),
    notes: raw.notes || '',
    minShell: raw.minShell || v,
  };
}

/** 顺序必须与 index.html 中的 <script> 顺序一致，模块之间有依赖 */
const SCRIPTS = [
  'core/rules.js',
  'core/geo-dict.js',
  'core/mapper.js',
  'core/text.js',
  'core/table.js',
  'core/zip.js',
  'core/xlsx.js',
  'core/docx.js',
  'core/doc.js',
  'core/sniff.js',
  'core/pdf.js',
  'core/pdf-redact.js',
  'core/pdf-mask.js',
  'core/pdf-cover.js',
  'core/profile.js',
  'core/pipeline.js',
  'core/restore.js',
  'core/secretbox.js',
  'assets/app.js',
  'assets/restore-ui.js',
];

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

function inlineHtml() {
  let html = read('index.html');
  const css = read('assets/style.css');

  const linkTag = /<link[^>]+href="assets\/style\.css"[^>]*>/;
  if (!linkTag.test(html)) throw new Error('index.html 中未找到样式表引用');
  html = html.replace(linkTag, function () { return '<style>\n' + css.trimEnd() + '\n</style>'; });

  for (const rel of SCRIPTS) {
    const tag = new RegExp('<script src="' + rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"><\\/script>');
    if (!tag.test(html)) throw new Error('index.html 中未找到脚本引用：' + rel);
    const code = read(rel);
    if (code.indexOf('</script') >= 0) throw new Error(rel + ' 含有 </script，无法安全内联');
    html = html.replace(tag, function () { return '<script>\n' + code.trimEnd() + '\n</script>'; });
  }

  const left = html.match(/(?:src|href)="(?!data:|#)[^"]+"/g);
  if (left) throw new Error('内联后仍有外部引用：' + left.join(', '));

  return html;
}

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/* ================================================================
 * 1. 单文件 HTML
 * ================================================================ */
const VER = versionInfo();
const html = inlineHtml();

fs.mkdirSync(DIST, { recursive: true });

const outName = arg('--out') || ('脱敏工具' + VER.short + '.html');
const outPath = path.join(DIST, outName);

fs.writeFileSync(outPath, html, 'utf8');

const kb = (fs.statSync(outPath).size / 1024).toFixed(0);
console.log('版本：' + VER.version + '（' + VER.short + '）');
console.log('单文件版：dist/' + outName + '  ' + kb + ' KB');
console.log('包含模块：' + SCRIPTS.length + ' 个脚本 + 1 个样式表');

/* ================================================================
 * 2. --pkg：鸿蒙分发包（启动器 + 载荷 + version.js + 说明 + zip）
 * ================================================================ */

/**
 * 用项目自带的 core/zip.js 打包，不依赖系统 Python。
 *
 * 为什么不用 python3：Windows 上通常没有 python3，会让 node build.js --pkg 直接失败。
 * core/zip.js 是工具自己的模块，天然可用，且已写好中文文件名的 UTF-8 标志位（bit 11）。
 * createZip 返回 Promise（内部可能用 CompressionStream），因此本段用 async 函数 + main 驱动。
 */
async function makeZip(srcDir, zipPath, top) {
  const DZ = require('./core/zip.js');
  const entries = [];
  (function walk(dir, base) {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = base ? base + '/' + name : name;
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full, rel);
      else entries.push({ name: top + '/' + rel, data: new Uint8Array(fs.readFileSync(full)) });
    }
  })(srcDir, '');
  const buf = await DZ.createZip(entries);
  fs.writeFileSync(zipPath, Buffer.from(buf));
}

async function buildPackage() {
  const pkgBase = path.join(DIST, '分发包');
  const stage = path.join(pkgBase, '脱敏工具' + VER.short);
  const zipPath = path.join(pkgBase, '脱敏工具' + VER.short + '.zip');

  fs.mkdirSync(pkgBase, { recursive: true });
  if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true });
  fs.mkdirSync(stage, { recursive: true });

  // 1. 载荷：固定名，启动器按此名跳转，跨版本不变
  fs.copyFileSync(outPath, path.join(stage, '脱敏工具.html'));

  // 2. 启动器
  fs.copyFileSync(path.join(ROOT, '双击启动.html'), path.join(stage, '双击启动.html'));

  // 3. version.js：启动器比对本地版本用
  fs.writeFileSync(path.join(stage, 'version.js'),
    "window.TOOL_VERSION = '" + VER.version + "';\n", 'utf8');

  // 4. 使用说明
  fs.copyFileSync(path.join(ROOT, '使用说明.txt'), path.join(stage, '使用说明.txt'));

  // 5. zip + SHA256
  await makeZip(stage, zipPath, '脱敏工具' + VER.short);
  const sum = sha256(zipPath);

  console.log('');
  console.log('鸿蒙分发包：dist/分发包/' + path.basename(stage) + '/');
  console.log('鸿蒙分发包 zip：' + path.basename(zipPath) + '  ' +
    (fs.statSync(zipPath).size / 1024).toFixed(0) + ' KB');
  console.log('zip SHA256：' + sum);

  return { stage, zipPath, sum };
}

/* ================================================================
 * 3. --manifest：发版清单（三平台共用）
 * ================================================================ */
function buildManifest(pkg) {
  const relDir = path.join(DIST, 'releases');
  const verDir = path.join(relDir, 'versions', VER.version);
  fs.mkdirSync(verDir, { recursive: true });

  // 载荷：三平台更新都用这一份
  const payloadPath = path.join(verDir, '脱敏工具.html');
  fs.copyFileSync(outPath, payloadPath);

  const htmlSum = sha256(payloadPath);
  const htmlSize = fs.statSync(payloadPath).size;

  const manifest = {
    version: VER.version,
    date: VER.date,
    notes: VER.notes,
    minShell: VER.minShell,
    payload: {
      file: VER.version + '/脱敏工具.html',
      sha256: htmlSum,
      size: htmlSize,
    },
    // 鸿蒙压缩包（可选：桌面端不需要）
    harmony: pkg ? {
      file: VER.version + '/脱敏工具' + VER.short + '.zip',
      sha256: pkg.sum,
      size: fs.statSync(pkg.zipPath).size,
    } : undefined,
    // 桌面安装包（由 CI 填入，本地构建时为空）
    desktop: {
      windows: null,
      macos: null,
    },
  };

  const manifestPath = path.join(relDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // ---------------------------------------------------------------
  // 同时生成 manifest.js —— 浏览器启动器（双击启动.html）用的是这种格式。
  //
  // 为什么两种格式都要：
  //   Tauri 桌面版：Rust 用 https 拉 manifest.json + manifest.sig 自己验签
  //   浏览器启动器：只能 <script src> 注入，需要 JS 文件设置全局变量
  //                 （浏览器读不了跨域 JSON，也不该在启动器里塞验签逻辑）
  //
  // 两者内容一致，只是包装不同。发版时两个文件都要上传。
  // ---------------------------------------------------------------
  // 下载地址：绝对 URL，供浏览器启动器「下载新版」按钮和鸿蒙用户直取 zip。
  // 由 --base <url> 传入更新源根地址（不带尾斜杠），例：
  //   node build.js --all --base https://192.168.8.6:9000/update/pii
  // 未传则留空，启动器会显示「下载」按钮但 href 无效。
  const base = (process.argv.find(a => a.startsWith('--base=')) || '').slice(7).replace(/\/+$/, '');
  const downloadUrl = base ? base + '/' + manifest.harmony.file : '';
  const jsManifest = {
    version: manifest.version,
    date: manifest.date,
    notes: manifest.notes,
    mandatoryBelow: manifest.minShell || '',
    download: downloadUrl,
    sha256: manifest.payload.sha256,
  };
  const jsPath = path.join(relDir, 'manifest.js');
  fs.writeFileSync(jsPath,
    '/* 自动生成，勿手改 —— manifest.json 的浏览器启动器版本 */\n' +
    'window.DESK_UPDATE_MANIFEST = ' + JSON.stringify(jsManifest, null, 2) + ';\n',
    'utf8');

  // 同步把 zip 也放进 releases（鸿蒙用户从这里拉）
  if (pkg) fs.copyFileSync(pkg.zipPath, path.join(verDir, path.basename(pkg.zipPath)));

  console.log('');
  console.log('发版清单：dist/releases/manifest.json');
  console.log('          dist/releases/manifest.js（浏览器启动器用）');
  console.log('  载荷：' + VER.version + '/脱敏工具.html  ' + (htmlSize / 1024).toFixed(0) + ' KB');
  console.log('  载荷 SHA256：' + htmlSum);
  console.log('  ⚠ 还需要签名：node tools/sign-manifest.js → manifest.sig');

  return manifestPath;
}

/* ================================================================ */
async function main() {
  const wantPkg = process.argv.includes('--pkg') || process.argv.includes('--all');
  const wantManifest = process.argv.includes('--manifest') || process.argv.includes('--all');

  let pkg = null;
  if (wantPkg) pkg = await buildPackage();
  if (wantManifest) buildManifest(pkg);

  // 提醒：启动器更新源是否已配置
  if (wantPkg) {
    const launcher = read('双击启动.html');
    const block = /var UPDATE_SOURCES = \[([\s\S]*?)\];/.exec(launcher);
    const configured = block && /'https?:/.test(block[1]);
    if (!configured) {
      console.log('');
      console.log('⚠ 双击启动.html 的 UPDATE_SOURCES 还是空的——这个鸿蒙包不会检查更新。');
      console.log('  GitLab 地址定下来后：填进数组，重新 node build.js --pkg。');
    }
  }
}

main().catch(function (e) {
  console.error('构建失败：' + (e && e.message || e));
  process.exit(1);
});
