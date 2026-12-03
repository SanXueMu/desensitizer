//! 脱敏工具 4.0 —— Tauri 原生壳（Windows / macOS）
//!
//! 设计要点：
//!   1. **前端一行不改**：载荷就是 build.js 产出的单文件 HTML（CSP / 零依赖原样保留）
//!   2. **离线可用**：安装包内嵌一份初始载荷，没有网络也能正常用
//!   3. **自动更新**：启动后后台拉 manifest → ECDSA 验签 → SHA-256 校验 → 写入缓存 → 下次启动生效
//!   4. **安全**：载荷跑在系统 WebView 里，且载荷自身的 CSP `connect-src 'none'` 依然生效
//!      （网络请求全部发生在 Rust 侧，载荷 JS 拿不到网络能力）
//!
//! 文件布局（app_data_dir）：
//!   payload.html      当前使用的载荷（优先于内嵌版本）
//!   manifest.json     上次成功更新的清单（用于判断是否有新版）
//!   update.log        更新日志（排障用）
//!
//! 注意：窗口**只由本文件创建**（tauri.conf.json 里 app.windows 必须是空数组）。
//! 两处都定义会触发 "a webview with label `main` already exists" 并导致启动即崩。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::Write;
use std::path::PathBuf;

mod signature;
mod update;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// 应用版本（编译期来自 Cargo.toml，发版时与 src/version.json 保持一致）
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 编译期嵌入的初始载荷（保证离线首次可用）
const EMBEDDED_PAYLOAD: &str = include_str!("../resources/payload.html");

fn app_data() -> PathBuf {
    let dir = dirs_data_dir().join("com.desensitizer.tool");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn dirs_data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(p) = std::env::var("APPDATA") {
            return PathBuf::from(p);
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join("Library/Application Support");
        }
    }
    std::env::temp_dir()
}

/// 取当前应加载的载荷路径：优先缓存，其次内嵌。
/// 内嵌版本写到磁盘再用（WebView 只能加载真实路径）。
fn resolve_payload() -> PathBuf {
    let dir = app_data();
    let downloaded = dir.join("payload.html");
    let fallback = dir.join("payload.embedded.html");
    let owner = dir.join("payload.owner");

    // ① 应用升级检测：内嵌载荷随二进制一起变，但用户目录里可能躺着上一版
    //    自动更新下载的 payload.html。若不清掉，升到新版后界面仍是旧的。
    let upgraded = match fs::read_to_string(&owner) {
        Ok(v) => v.trim() != APP_VERSION,
        Err(_) => true, // 首次运行
    };
    if upgraded {
        if downloaded.exists() {
            let _ = fs::remove_file(&downloaded);
            update::log("应用已升级/首次运行，清除旧的下载载荷缓存");
        }
        // 同时清掉缓存的清单：里面记着"上次更新到的版本"，
        // 应用都换新了，这份记录就过期了，不清会让版本判断读到旧值。
        let cached_manifest = dir.join("manifest.json");
        if cached_manifest.exists() {
            let _ = fs::remove_file(&cached_manifest);
            update::log("应用已升级/首次运行，清除旧的清单缓存");
        }
        let _ = fs::write(&owner, APP_VERSION);
    }

    // ② 优先用自动更新下载的载荷（它比内嵌版新，否则不会被写下来）
    if let Ok(meta) = fs::metadata(&downloaded) {
        if meta.len() > 1024 {
            return downloaded;
        }
        update::log("下载载荷异常（过小），回退内嵌版");
    }

    // ③ 内嵌版落盘。是否重写**绝不能只比文件大小**：
    //    v3.7 → v4.0 的载荷字节数完全相同（都是 474137），因为 "v3.7"/"v4.0" 等长，
    //    只比大小会让旧文件永远不刷新，用户升级后看到的还是上一版界面
    //    （曾真实发生：标题一直是 v3.7）。改成逐字节比较，463KB 耗时几毫秒。
    let need_write = match fs::read(&fallback) {
        Ok(existing) => existing != EMBEDDED_PAYLOAD.as_bytes(),
        Err(_) => true,
    };
    if need_write {
        update::log(&format!(
            "内嵌载荷与磁盘缓存不一致，重写（{} 字节）",
            EMBEDDED_PAYLOAD.len()
        ));
        match fs::File::create(&fallback) {
            Ok(mut f) => {
                if let Err(e) = f.write_all(EMBEDDED_PAYLOAD.as_bytes()) {
                    update::log(&format!("写内嵌载荷失败：{}", e));
                }
            }
            Err(e) => update::log(&format!("创建内嵌载荷文件失败：{}", e)),
        }
    }
    if fallback.exists() { fallback } else { downloaded }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let payload = resolve_payload();
            update::log(&format!(
                "启动：载荷={} 大小={}",
                payload.display(),
                fs::metadata(&payload).map(|m| m.len()).unwrap_or(0)
            ));

            // 载荷是本地文件，直接转成 file:// URL 交给 WebView
            let url = match url::Url::from_file_path(&payload) {
                Ok(u) => u,
                Err(_) => {
                    update::log("载荷路径无法转 URL，加载空白页兜底");
                    url::Url::parse("about:blank").map_err(|e| e.to_string())?
                }
            };

            // 唯一一次窗口创建（见文件头注释：切勿在 tauri.conf.json 再定义窗口）
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("脱敏工具 v4.0")
                .inner_size(1180.0, 820.0)
                .min_inner_size(900.0, 600.0)
                .resizable(true)
                .center()
                // ★ 必须关闭 Tauri 内置拖放处理器。
                //   Tauri 默认接管 WebView 的 drag-drop（为的是给出原生文件路径），
                //   代价是**前端的 HTML5 drop 事件收不到**，拖文件进窗口毫无反应。
                //   本工具的文件处理全在 Web 层（File/Blob），不需要原生路径，
                //   因此关掉它、把拖放交还给前端 dragenter/dragover/drop。
                .disable_drag_drop_handler()
                .build();

            match win {
                Ok(_) => {}
                Err(e) => {
                    // 不 panic：panic 会因为 panic="abort" 直接 SIGABRT，用户只看到闪退
                    update::log(&format!("窗口创建失败：{}", e));
                    eprintln!("窗口创建失败：{}", e);
                    return Err(Box::new(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        format!("窗口创建失败：{}", e),
                    )));
                }
            }

            // 后台检查更新（不阻塞首屏）
            std::thread::spawn(|| {
                update::check_and_apply();
            });

            // 启动自检：2 秒后回读 WebView 实际 URL，确认载荷真的加载了
            // （file:// 若被 WebView 拒绝会停在 about:blank，此时日志能看出来）
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(2));
                if let Some(win) = handle.get_webview_window("main") {
                    match win.url() {
                        Ok(u) => update::log(&format!("WebView 实际 URL：{}", u)),
                        Err(e) => update::log(&format!("读取 WebView URL 失败：{}", e)),
                    }
                } else {
                    update::log("自检：找不到 main 窗口");
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| {
            // 顶层兜底：记录日志而不是裸 panic
            update::log(&format!("应用启动失败：{}", e));
            eprintln!("应用启动失败：{}", e);
            std::process::exit(1);
        });
}

/// 供 update 模块使用
pub fn data_dir() -> PathBuf {
    app_data()
}
