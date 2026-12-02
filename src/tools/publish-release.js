#!/usr/bin/env node
/**
 * tools/publish-release.js —— 把构建产物发布到 GitLab Release（v4.0）
 *
 *   GITLAB_TOKEN=xxx GITLAB_PROJECT_ID=123 node tools/publish-release.js
 *
 * 环境变量：
 *   GITLAB_TOKEN        Project Access Token（api 权限）
 *   GITLAB_PROJECT_ID   项目 ID（数字，比路径可靠）
 *   GITLAB_HOST         默认 https://gitlab.com，公司 GitLab 填自己的域名
 *
 * 做三件事：
 *   1. 上传载荷与 manifest 到 Generic Package（可匿名下载）
 *   2. 创建 Release（tag = v4.0.0）
 *   3. 把桌面安装包挂到 Release 附件（如果存在）
 *
 * 为什么用 Generic Package 而不是仓库文件：
 *   仓库 raw 端点带 x-content-type-options: nosniff，且无 CORS —— 实测不能当更新源。
 *   Generic Package 走 package registry，返回正常的 content-type 且支持 ACAO。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');

const SRC = path.join(__dirname, '..');
const PROJECT = path.join(SRC, '..');
const DIST = path.join(PROJECT, 'dist');

const HOST = process.env.GITLAB_HOST || 'https://gitlab.com';
const PROJECT_ID = process.env.GITLAB_PROJECT_ID;
const TOKEN = process.env.GITLAB_TOKEN;

if (!PROJECT_ID || !TOKEN) {
  console.error('缺环境变量：GITLAB_PROJECT_ID / GITLAB_TOKEN');
  process.exit(1);
}

const VER = JSON.parse(fs.readFileSync(path.join(SRC, 'version.json'), 'utf8'));
const TAG = 'v' + VER.version;

function request(method, urlPath, body, contentType) {
  return new Promise((resolve, reject) => {
    const u = new URL(HOST + urlPath);
    const opts = {
      method,
      headers: {
        'PRIVATE-TOKEN': TOKEN,
        ...(contentType ? { 'Content-Type': contentType } : {}),
        ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
      },
    };
    const req = https.request(u, opts, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function uploadGenericPackage(filePath, pkgName, targetPath) {
  const data = fs.readFileSync(filePath);
  const url = `/api/v4/projects/${PROJECT_ID}/packages/generic/${pkgName}/${VER.version}/${encodeURIComponent(targetPath)}`;
  const res = await request('PUT', url, data, 'application/octet-stream');
  if (res.status >= 200 && res.status < 300) {
    console.log('  ✓ ' + targetPath + '（' + (data.length / 1024).toFixed(0) + ' KB）');
  } else {
    console.error('  ✗ ' + targetPath + ' → HTTP ' + res.status + ' ' + res.body.slice(0, 200));
  }
  return res.status;
}

async function main() {
  console.log('发布 ' + TAG + ' 到 ' + HOST);

  const relDir = path.join(DIST, 'releases');
  if (!fs.existsSync(path.join(relDir, 'manifest.json'))) {
    console.error('找不到 dist/releases/manifest.json，先跑 node src/build.js --all && node src/tools/sign-manifest.js');
    process.exit(1);
  }

  // 真实下载地址（Release 永久链接，匿名可访问）
  const BASE = HOST + '/api/v4/projects/' + PROJECT_ID + '/releases/permalink/latest/downloads';

  // manifest.js 的 download 字段要填真实地址，否则启动器的「下载新版本」按钮点了没反应。
  // 用鸿蒙 zip 的永久链接（浏览器用户下 zip 最通用）。
  const jsPath = path.join(relDir, 'manifest.js');
  if (fs.existsSync(jsPath)) {
    const dj = JSON.parse(fs.readFileSync(path.join(relDir, 'manifest.json'), 'utf8'));
    const zipName = (dj.harmony && dj.harmony.file) ? path.basename(dj.harmony.file) : '';
    const jsManifest = {
      version: dj.version,
      date: dj.date,
      notes: dj.notes,
      mandatoryBelow: dj.minShell || '',
      download: zipName ? BASE + '/' + encodeURIComponent(VER.version + '/' + zipName) : BASE,
      sha256: dj.payload.sha256,
    };
    fs.writeFileSync(jsPath,
      '/* 自动生成，勿手改 —— manifest.json 的浏览器启动器版本 */\n' +
      'window.DESK_UPDATE_MANIFEST = ' + JSON.stringify(jsManifest, null, 2) + ';\n',
      'utf8');
    console.log('  ✓ 已回填 manifest.js 的下载地址');
  }

  console.log('1) 上传 Generic Package');
  await uploadGenericPackage(path.join(relDir, 'manifest.json'), 'desensitizer', 'manifest.json');
  await uploadGenericPackage(path.join(relDir, 'manifest.sig'), 'desensitizer', 'manifest.sig');
  // 浏览器启动器要的是 manifest.js（两种格式都传，客户端按自己需要取）
  if (fs.existsSync(jsPath)) {
    await uploadGenericPackage(jsPath, 'desensitizer', 'manifest.js');
  }

  // 载荷
  const payloadDir = path.join(relDir, 'versions', VER.version);
  for (const f of fs.readdirSync(payloadDir)) {
    await uploadGenericPackage(path.join(payloadDir, f), 'desensitizer',
      VER.version + '/' + f);
  }

  console.log('2) 创建 Release');
  const manifest = JSON.parse(fs.readFileSync(path.join(relDir, 'manifest.json'), 'utf8'));
  const releaseBody = JSON.stringify({
    name: TAG,
    tag_name: TAG,
    description: [
      '## ' + TAG,
      '',
      manifest.notes || '',
      '',
      '- 载荷 SHA256：`' + manifest.payload.sha256 + '`',
      '- 载荷大小：' + manifest.payload.size + ' 字节',
    ].join('\n'),
  });
  const rel = await request('POST',
    `/api/v4/projects/${PROJECT_ID}/releases`, releaseBody, 'application/json');
  if (rel.status === 201) {
    console.log('  ✓ Release ' + TAG);
  } else if (rel.status === 409) {
    console.log('  （Release 已存在，跳过）');
  } else {
    console.error('  ✗ HTTP ' + rel.status + ' ' + rel.body.slice(0, 300));
  }

  console.log('');
  console.log('完成。客户端更新源应配置为：');
  console.log('  ' + HOST + '/api/v4/projects/' + PROJECT_ID + '/releases/permalink/latest/downloads');
}

main().catch((e) => {
  console.error('发布失败：' + e.message);
  process.exit(1);
});
