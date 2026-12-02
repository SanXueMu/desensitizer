# macOS 打包环境变化清单（2026-12-01）

> 基于本次 v4.0 Tauri 打包全过程实测，不是估算。
> 结论先行：**项目内 ~4.1 GB，项目外 ~0.8 MB；其中约 4.0 GB 可安全清理，清理后不影响已构建的 .app。**

---

## 一、总览

| 位置 | 占用 | 可清理 | 说明 |
|---|---|---|---|
| 项目内 `.tools/` | **1542.6 MB** | ✅ 全部 | Rust 工具链，为编译装的 |
| 项目内 `shell/src-tauri/target/` | **2750.0 MB** | ✅ 大部分 | 编译缓存 |
| 项目内 `dist/` 等 | ~20 MB | ⚠️ 部分 | 构建产物，要保留交付件 |
| 项目外 `~/Library/` | ~0.8 MB | ✅ 全部 | 运行时缓存 + 崩溃报告 |
| **合计** | **约 4.1 GB** | **约 4.0 GB** | |

> **重要**：`~/.cargo` 和 `~/.rustup` **不存在**。当初安装 Rust 时 `~/.cargo` 被系统拒绝写入，我改到了项目内 `.tools/rust/`，所以**没有污染你的全局环境**。这是本次最值得庆幸的一点。

---

## 二、项目内新增（/Users/passions/projects/zth/desensitizer/）

### 2.1 Rust 工具链 —— 1542.6 MB

| 路径 | 大小 | 用途 | 可清理 |
|---|---|---|---|
| `.tools/rust/cargo/` | **754.2 MB** | cargo/rustc 可执行文件 + 已下载的 crate 源码（tauri/p256/sha2 等全部依赖）+ tauri-cli 二进制 | ✅ 删了以后重建需重装（约 15 分钟） |
| `.tools/rust/rustup/` | **569.8 MB** | rustup 管理的工具链本体、标准库、文档、组件 | ✅ 同上 |
| `.tools/cfhome/` | 0.04 MB | 早期 wrangler（Cloudflare）残留，与本次无关 | ✅ 可删 |

**为什么装在项目内**：`~/.cargo` 被沙箱拒绝（`Operation not permitted`），改到工作区才能装。

### 2.2 编译缓存 —— 2750.0 MB

| 路径 | 大小 | 用途 | 可清理 |
|---|---|---|---|
| `shell/src-tauri/target/debug/` | **1762.8 MB** | 调试构建缓存（`cargo check`/`cargo test` 产生，含全部依赖的 debug 版本） | ✅ **最该删**，纯缓存，无任何价值 |
| `shell/src-tauri/target/release/` | **874.7 MB** | 发布构建缓存 + 最终 .app 产物 | ⚠️ 产物已拷到 `dist/`，这份可删 |
| `shell/src-tauri/target/x86_64-pc-windows-msvc/` | **112.3 MB** | 尝试交叉编译 Windows 时下载的依赖（**编译失败**，全是废料） | ✅ **必删**，完全无用的失败尝试残留 |

**target 目录是最大的空间黑洞，且 100% 是缓存**，删掉只影响下次编译速度（首次重编约 10 分钟）。

### 2.3 密钥 —— 8 KB

| 路径 | 大小 | 用途 | 可清理 |
|---|---|---|---|
| `.keys/private.jwk` | 4 KB | **ECDSA P-256 私钥**，用于签名 manifest | ❌ **绝对不能删**！删了旧版客户端无法验证新签名 |
| `.keys/public.jwk` | 4 KB | 对应公钥（已烧进 .app 二进制） | ❌ 不要删 |

> 已加入 `.gitignore`，不会进仓库。建议你**另外备份一份到密码管理器**——私钥丢了，所有已分发的客户端就再也收不到更新了。

### 2.4 构建产物 —— 18.3 MB

| 路径 | 大小 | 用途 | 可清理 |
|---|---|---|---|
| `dist/脱敏工具-4.0.0.app` | 4.1 MB | **macOS 应用成品** | ❌ 保留 |
| `dist/脱敏工具v4.0.html` | 464 KB | 单文件版（鸿蒙/浏览器用） | ❌ 保留 |
| `dist/分发包/脱敏工具v4.0.zip` | 156 KB | 鸿蒙分发包 | ❌ 保留 |
| `dist/脱敏工具v4.0-Windows构建包.zip` | 845 KB | 给 Windows 构建用 | ⚠️ 拷到 Windows 后可删 |
| `dist/releases/manifest.json` + `.sig` | 1 KB | 发版清单与签名 | ❌ 保留（发版要用） |
| `dist/archive/` | ~3 MB | 历史版本归档（v3.0~v3.8、旧 Demo） | ⚠️ 想留个念可保留 |
| `dist/分发包/脱敏工具v3.x.zip` 等 | ~1 MB | 历史分发包 | ⚠️ 同上 |

### 2.5 源码 —— 约 2 MB

| 路径 | 大小 | 说明 |
|---|---|---|
| `src/` | 0.9 MB | 源码（core 17 模块 + 界面 + 测试 + 工具） |
| `shell/src-tauri/src/` 等 | ~1 MB | Tauri 壳源码、图标、载荷 |
| `docs/` | 0.9 MB | 方案文档 |

**全部保留**，这是项目本体。

---

## 三、项目外新增（~/Library/）—— 约 0.8 MB

| 路径 | 大小 | 用途 | 可清理 |
|---|---|---|---|
| `~/Library/Logs/DiagnosticReports/desensitizer-*.ips` | **288 KB**（9 个） | 崩溃报告，全部是今天 13:36-13:45 调试期产生的（`main.rs` 窗口重复创建那个 bug） | ✅ **可全删**，留着只是垃圾 |
| `~/Library/Application Support/com.desensitizer.tool/` | **472 KB** | 应用运行数据：`payload.embedded.html`（463KB 载荷）+ `update.log` + `payload.owner` | ⚠️ 删了会重新生成内嵌载荷，无副作用 |
| `~/Library/WebKit/com.desensitizer.tool/` | **284 KB** | WKWebView 数据（LocalStorage/IndexedDB/Cache 等） | ✅ 可删 |
| `~/Library/Caches/com.desensitizer.tool/` | **8 KB** | 应用缓存 | ✅ 可删 |
| `~/Library/Preferences/com.desensitizer.tool.plist` | 4 KB | 记录文件选择对话框上次位置和尺寸 | ✅ 可删 |
| `~/Library/Application Support/CrashReporter/desensitizer_*.plist` | 4 KB | 崩溃统计计数器 | ✅ 可删 |
| `~/Library/Saved Application State/com.desensitizer.tool.savedState` | 不存在 | — | — |
| `~/Library/HTTPStorages/com.desensitizer.tool` | 不存在 | — | — |

### 已确认**没有**产生的（避免误判）

| 项 | 实测结果 |
|---|---|
| `~/.cargo/`、`~/.rustup/` | **不存在** ✅ Rust 装在了项目内 |
| `~/Library/Developer/Xcode/DerivedData` 新增 | **0 个**，最近修改是 EasyMoney 项目（与本次无关） |
| clang 模块缓存新增 | **0 个文件**，最近修改 9 月 15 日 |
| 全局 npm 包 | **未安装任何 npm 包**（项目零 npm 依赖） |
| 系统扩展/内核扩展 | **无** |
| 开机启动项/LaunchAgent | **无** |
| 网络配置文件 | **无** |

---

## 四、清理建议

### 方案 A：激进清理（回收约 4.0 GB，推荐）

```bash
cd /Users/passions/projects/zth/desensitizer

# 1. 编译缓存（最大头，纯废料）
rm -rf shell/src-tauri/target          # 2750 MB
rm -rf shell/src-tauri/gen             # 0.3 MB

# 2. Rust 工具链（不打算再改 Tauri 壳就删）
rm -rf .tools                          # 1543 MB

# 3. 系统崩溃报告（本次调试产生）
rm -f ~/Library/Logs/DiagnosticReports/desensitizer-*.ips          # 288 KB
rm -f ~/Library/Application\ Support/CrashReporter/desensitizer_*.plist

# 4. 应用运行缓存
rm -rf ~/Library/WebKit/com.desensitizer.tool
rm -rf ~/Library/Caches/com.desensitizer.tool
rm -f  ~/Library/Preferences/com.desensitizer.tool.plist
```

**回收约 4.0 GB。已构建的 `.app` 完全不受影响**（载荷已编进二进制，见下方验证）。

### 方案 B：温和清理（回收约 2.9 GB，保留工具链）

只删编译缓存和系统垃圾，保留 Rust 工具链以便随时改壳：

```bash
rm -rf shell/src-tauri/target shell/src-tauri/gen    # 2750 MB
rm -f ~/Library/Logs/DiagnosticReports/desensitizer-*.ips
```

> 保留 `.tools/` 的代价是 1.5 GB，好处是下次 `cargo tauri build` 只需 25 秒（重装工具链要 15 分钟）。

### 方案 C：全部保留

如果马上还要继续改 Tauri 壳（比如等 Windows 构建回来验证拖拽），建议保留 `.tools/` 和 `target/release`，只删：

```bash
rm -rf shell/src-tauri/target/debug                    # 1763 MB，debug 缓存最没用
rm -rf shell/src-tauri/target/x86_64-pc-windows-msvc   # 112 MB，失败尝试的废料
rm -f ~/Library/Logs/DiagnosticReports/desensitizer-*.ips
```

回收约 1.9 GB，保留全部有用的东西。

---

## 五、清理安全性验证

已验证的关键点：

1. **`.app` 自包含**：载荷通过 `include_str!` 编译进二进制（3.8 MB），`Contents/Resources/` 里另有一份 474 KB 备份。**删掉整个源码树和 .tools，`.app` 照样能运行**。
2. **单文件 HTML 自包含**：464 KB，双击即用，零外部依赖。
3. **鸿蒙 zip 自包含**：156 KB，解压即用。
4. **重建可行性**：`Cargo.lock` 已提交，删掉 `.tools` 后重装工具链可精确还原依赖版本；项目零 npm 依赖，不需要 `npm install`。

**唯一绝对不能删的**：`.keys/private.jwk`（签名私钥）。丢了就无法给已分发的客户端发新版本。

---

## 六、附：这些占用是怎么来的

| 阶段 | 产生内容 |
|---|---|
| 安装 Rust | `.tools/rust/` 1543 MB（cargo + rustup + 标准库） |
| `cargo check` / `cargo test` | `target/debug/` 1763 MB（含全部依赖的 debug 编译产物） |
| `cargo tauri build` × 4 次 | `target/release/` 875 MB（每次重新链接） |
| `cargo install tauri-cli` | 约 500 MB（编译期依赖，最后并入 cargo 目录） |
| 尝试交叉编译 Windows | `target/x86_64-pc-windows-msvc/` 112 MB（**失败，纯废料**） |
| 运行 .app 调试 | `~/Library/` 约 0.8 MB（崩溃报告 + WebKit 数据） |
