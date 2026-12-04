#!/usr/bin/env node
/**
 * macOS 构建脚本 —— 一条命令产出可交付的 .app 和安装用 zip
 *
 * 用法：
 *   node shell/build-macos.js            # 构建 .app 并打成 zip
 *   node shell/build-macos.js --no-zip   # 只构建 .app
 *
 * ⚠️ 这个脚本存在的原因（踩过的坑，别绕过它）
 *
 * Tauri 2 的 bundle.macOS 配置**不支持**注入任意 Info.plist 键，
 * 而自动更新需要两个键：
 *
 *   1. NSLocalNetworkUsageDescription
 *      macOS 15+ 的「本地网络」权限。更新源是内网地址（192.168.8.6）时，
 *      缺这个键 → 系统静默拒绝外连，进程报「No route to host」，
 *      而且**不弹权限窗**，表面现象就是「更新一直没反应」。
 *      这个坑实际踩过一次，排查了很久。
 *
 *   2. NSAppTransportSecurity / 无特殊需要保持默认
 *
 * 所以流程是：cargo tauri build → 注入 plist 键 → 重新签名。
 * 手动 `cargo tauri build` 出来的 .app 缺少这些键，能跑但更新不通。
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SRC_TAURI = path.join(__dirname, 'src-tauri');
const BUNDLE = path.join(SRC_TAURI, 'target/release/bundle/macos/脱敏工具.app');
const DIST = path.join(__dirname, '..', 'dist');

/** 需要注入 Info.plist 的键（键名 → 值，值统一按 string 写） */
const PLIST_KEYS = {
  // 访问内网更新源必须声明用途，否则 macOS 静默阻断局域网连接
  NSLocalNetworkUsageDescription: '需要访问公司内网更新服务器，以检查并下载脱敏工具的新版本',
};

function sh(cmd, opts = {}) {
  return execSync(cmd, { stdio: 'inherit', env: buildEnv(), ...opts });
}

/**
 * 构建环境：Rust 工具链装在项目内 .tools/rust（~/.cargo 被沙箱拒写），
 * 不能指望调用者事先 export —— execSync 起的是 /bin/sh，父进程的 export 未必可靠继承。
 * 这里显式探测并注入，保证 `node shell/build-macos.js` 在任何 shell 下都能跑。
 */
function buildEnv() {
  const root = path.join(__dirname, '..');
  const cargoHome = path.join(root, '.tools/rust/cargo');
  const rustupHome = path.join(root, '.tools/rust/rustup');
  const env = Object.assign({}, process.env);
  if (fs.existsSync(path.join(cargoHome, 'bin/cargo'))) {
    env.CARGO_HOME = env.CARGO_HOME || cargoHome;
    env.RUSTUP_HOME = env.RUSTUP_HOME || rustupHome;
    env.PATH = path.join(cargoHome, 'bin') + ':' + (env.PATH || '');
  }
  return env;
}

function plistGet(app, key) {
  try {
    return execSync(`/usr/libexec/PlistBuddy -c "Print :${key}" "${app}/Contents/Info.plist"`, {
      encoding: 'utf8', env: buildEnv(),
    }).trim();
  } catch {
    return null;
  }
}

function plistSet(app, key, value) {
  execSync(`/usr/libexec/PlistBuddy -c "Delete :${key}" "${app}/Contents/Info.plist" 2>/dev/null || true`, { env: buildEnv() });
  execSync(
    `/usr/libexec/PlistBuddy -c "Add :${key} string ${JSON.stringify(value)}" "${app}/Contents/Info.plist"`,
    { env: buildEnv() }
  );
}

function main() {
  const noZip = process.argv.includes('--no-zip');

  console.log('① 构建 .app（含 company-ca 特性，否则内网 HTTPS 验签失败）');
  sh('cargo tauri build --bundles app --features company-ca', { cwd: SRC_TAURI });

  if (!fs.existsSync(BUNDLE)) {
    console.error(`✗ 未找到构建产物：${BUNDLE}`);
    process.exit(1);
  }

  console.log('② 注入 Info.plist 权限声明');
  for (const [key, value] of Object.entries(PLIST_KEYS)) {
    plistSet(BUNDLE, key, value);
    const check = plistGet(BUNDLE, key);
    if (check !== value) {
      console.error(`✗ 注入失败：${key}`);
      process.exit(1);
    }
    console.log(`   ${key} = ${value}`);
  }

  console.log('③ 重新签名（改过 Info.plist 必须重签，否则签名失效）');
  sh(`codesign --force --deep --sign - "${BUNDLE}"`);

  console.log('④ 校验签名与 plist 语法');
  execSync(`codesign --verify --deep --strict "${BUNDLE}"`, { stdio: 'inherit' });
  execSync(`plutil -lint "${BUNDLE}/Contents/Info.plist"`, { stdio: 'inherit' });

  const version = plistGet(BUNDLE, 'CFBundleShortVersionString');
  const appOut = path.join(DIST, `脱敏工具-${version}.app`);
  console.log(`⑤ 复制到 dist：${path.basename(appOut)}`);
  fs.rmSync(appOut, { recursive: true, force: true });
  execSync(`cp -R "${BUNDLE}" "${appOut}"`);

  if (!noZip) {
    const zipOut = path.join(DIST, `Desensitizer-${version}-macos.zip`);
    console.log(`⑥ 打包安装用 zip：${path.basename(zipOut)}`);
    fs.rmSync(zipOut, { force: true });
    // ditto 能保留 .app 的符号链接、扩展属性与签名，普通 zip 会破坏签名
    execSync(`ditto -c -k --sequesterRsrc --keepParent "${appOut}" "${zipOut}"`);
    const mb = (fs.statSync(zipOut).size / 1024 / 1024).toFixed(1);
    console.log(`   ${zipOut}  ${mb} MB`);
  }

  console.log('\n✓ 完成');
  console.log(`  版本：${version}`);
  console.log(`  产物：${appOut}`);
  console.log('\n提示：分发给同事用 zip（解压即用），.app 目录不能直接传输。');
}

main();
