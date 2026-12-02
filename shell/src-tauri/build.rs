// build.rs —— Tauri 构建钩子
// 主要作用：确保 resources/payload.html 存在（Tauri 的 resource 机制要求文件已就位）
fn main() {
    // 载荷由 ../sync-payload.js 准备好；这里只做存在性检查，避免静默打出空壳
    let p = std::path::Path::new("resources/payload.html");
    if !p.exists() {
        panic!("resources/payload.html 不存在，先跑 node shell/sync-payload.js");
    }
    println!("cargo:rerun-if-changed=resources/payload.html");
    tauri_build::build()
}
