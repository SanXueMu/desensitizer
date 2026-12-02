#!/usr/bin/env node
/**
 * pack.js —— 出源码树分发包（v3.3 新增，v3.6 沿用）
 *
 *   node build.js && node pack.js      → dist/脱敏工具v3.8.zip
 *
 * 做三件事：
 *   1. 把整棵源码树复制到 dist/脱敏工具v3.8/（排除 dist 自身与测试产物）；
 *   2. 用 core/zip.js 打包，给每个条目置 UTF-8 文件名标记位（bit 11）——
 *      Windows 资源管理器解压中文名才不乱码，系统 zip 命令不保证；
 *   3. 校验：单文件 HTML 必须在包里，且包里不含 node_modules / .bak 之类垃圾。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { createZip } = require('./core/zip.js');

const ROOT = __dirname;
const NAME = '脱敏工具v3.8';
const DIST = path.join(ROOT, 'dist');
const OUTDIR = path.join(DIST, NAME);

const SKIP_DIRS = new Set(['dist', 'node_modules', '.git']);
const SKIP_FILES = /\.(bak|tmp|log)$/i;

function walk(dir, base, out) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = base ? base + '/' + name : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walk(full, rel, out);
    } else if (!SKIP_FILES.test(name)) {
      out.push({ rel: rel, full: full });
    }
  }
  return out;
}

(async function main() {
  const single = path.join(ROOT, NAME + '.html');
  if (!fs.existsSync(single)) {
    console.error('缺少 ' + NAME + '.html，请先运行 node build.js');
    process.exit(1);
  }

  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(OUTDIR, { recursive: true });

  const files = walk(ROOT, '', []);
  const entries = [];
  for (const f of files) {
    const dest = path.join(OUTDIR, f.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.full, dest);
    entries.push({ name: NAME + '/' + f.rel, data: new Uint8Array(fs.readFileSync(f.full)) });
  }

  const bytes = await createZip(entries);
  const zipPath = path.join(DIST, NAME + '.zip');
  fs.writeFileSync(zipPath, bytes);

  const hasHtml = entries.some(function (e) { return e.name === NAME + '/' + NAME + '.html'; });
  if (!hasHtml) {
    console.error('包内缺少单文件版 ' + NAME + '.html');
    process.exit(1);
  }

  console.log('分发包：dist/' + NAME + '.zip');
  console.log('  条目 ' + entries.length + ' 个，' + (bytes.length / 1024).toFixed(0) + ' KB');
  console.log('  目录 dist/' + NAME + '/');
})().catch(function (e) {
  console.error('打包失败：', e && e.stack ? e.stack : e);
  process.exit(1);
});
