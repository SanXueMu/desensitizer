#!/usr/bin/env node
/**
 * shell/build-windows.js —— Windows 包构建说明与检查（4.0）
 *
 * ⚠️ Windows .exe **不能在 macOS/Linux 上交叉编译**（需要 MSVC + Windows SDK）。
 * 本脚本只做前置检查与命令提示，实际构建必须在 Windows 上执行。
 *
 * 三种可行路径：
 *   A. GitLab CI Windows Runner（推荐，见 .gitlab-ci.yml 的 build-windows job）
 *   B. 任意一台 Windows 机器手动构建
 *   C. GitHub Actions 免费 Windows runner
 *
 * 跑法：node shell/build-windows.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

console.log('=== Windows 包构建检查 ===');
console.log('当前平台：' + os.platform() + ' ' + os.arch());
console.log('');

const isWin = os.platform() === 'win32';

if (!isWin) {
  console.log('❌ 当前不是 Windows，无法构建 .exe');
  console.log('');
  console.log('原因：Windows 原生包需要链接 MSVC 运行时与 Windows SDK，');
  console.log('      必须在 Windows 上编译（Rust 不支持从 macOS 交叉编译到 MSVC）。');
  console.log('');
  console.log('可选方案：');
  console.log('');
  console.log('【方案 A】GitLab CI Windows Runner（推荐）');
  console.log('  .gitlab-ci.yml 已配好 build-windows job，推 tag 自动构建。');
  console.log('  需要管理员给一个 Windows runner（tag: windows）。');
  console.log('');
  console.log('【方案 B】手动在一台 Windows 上构建');
  console.log('  1. 装 Node 20 + Rust（https://win.rustup.rs）');
  console.log('  2. 装 Visual Studio Build Tools（勾选「C++ 生成工具」）');
  console.log('  3. 克隆仓库，执行：');
  console.log('       node src/build.js');
  console.log('       node shell/sync-payload.js');
  console.log('       cd shell/src-tauri');
  console.log('       cargo install tauri-cli --version "^2"');
  console.log('       cargo tauri build');
  console.log('  4. 产物在 shell/src-tauri/target/release/bundle/nsis/*.exe');
  console.log('');
  console.log('【方案 C】GitHub Actions（免费，推荐）');
  console.log('  推 tag（如 v4.0.0）触发 .github/workflows/build-windows.yml，');
  console.log('  自动在 windows-latest 上构建并创建 Release；');
  console.log('  产物再上传到公司 nginx 分发目录。');
  process.exit(0);
}

// ---- 以下是 Windows 上的检查 ----
console.log('✅ 平台正确，开始检查依赖');

function check(cmd, name, hint) {
  const { execSync } = require('child_process');
  try {
    const out = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    console.log('  ✅ ' + name + '：' + out.split('\n')[0]);
    return true;
  } catch (e) {
    console.log('  ❌ ' + name + ' 未安装' + (hint ? '（' + hint + '）' : ''));
    return false;
  }
}

let ok = true;
ok = check('node --version', 'Node.js', 'https://nodejs.org') && ok;
ok = check('cargo --version', 'Rust', 'https://win.rustup.rs') && ok;
ok = check('cargo tauri --version', 'Tauri CLI', 'cargo install tauri-cli --version "^2"') && ok;

console.log('');
if (!ok) {
  console.log('先补齐上面的依赖再构建');
  process.exit(1);
}

console.log('开始构建...');
const { execSync } = require('child_process');
try {
  execSync('node src/build.js', { stdio: 'inherit', cwd: path.join(__dirname, '..') });
  execSync('node shell/sync-payload.js', { stdio: 'inherit', cwd: path.join(__dirname, '..') });
  execSync('cargo tauri build', { stdio: 'inherit', cwd: path.join(__dirname, 'src-tauri') });
  console.log('');
  console.log('✅ 构建完成，产物：');
  console.log('  shell/src-tauri/target/release/bundle/nsis/');
} catch (e) {
  console.error('构建失败：' + e.message);
  process.exit(1);
}
