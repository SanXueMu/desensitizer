# 脱敏工具三平台封装与 GitLab 自动分发方案（v3）

> **⚠ 2026-11-12 起本文已被简化方案取代（当前范围）**：鸿蒙封装放弃、GitLab 渠道放弃，
> 现行方案见《浏览器形态简化分发方案.md》（启动器 + 载荷，已实施完毕）。
> 本文价值：Tauri/ArkTS 壳、minisign 验签、GitLab Release 永久链接等调研结论仍然成立，
> 作为技术储备；若未来需要桌面安装体验或后台静默更新，从这里继续。

> 适用范围：脱敏工具 v3.2 及后续版本的三平台（Windows / macOS / 鸿蒙）封装、分发与自动更新。
> 与《分发与部署方案对比.md》（下称 v2 文档）的关系：v2 解决"网页形态怎么分发"；本文解决新提出的三个需求——
> ①封装为三平台原生版本；②优先用公司 GitLab 做分发渠道；③向已安装用户自动推送新版本。
> v2 第 8 节"不建议打 Electron、不建议做自动更新"的两条结论，其前提（纯网页形态、更新检查必须写在页面里）已被新需求改变，本文第 1 节说明如何在满足新需求的同时保住核心安全属性。
> 本文所有外部事实均标注来源；未能在本次调研中直接核实的事项列入第 9 节"待验证/待决策"。

---

## 0. 结论摘要

**推荐：壳/载荷分离 + Tauri（Windows/macOS）+ ArkWeb HAP（鸿蒙）+ GitLab Releases 永久链接做更新源，minisign 签名链保证完整性与来源可校验。**

1. **工具本体（单文件 HTML）不动，永远只是"载荷"**。它继续零依赖、零网络请求、数据不出本机。三平台各套一个极薄的"壳"（系统 WebView + 更新器），壳负责版本检查、下载、验签、换载荷——**页面本身仍然一行联网代码都没有**，"F12 Network 面板为空"的合规自证能力完整保留。
2. **更新频率解耦**。规则修补、缺陷修复（如 v3.1 的姓名漏脱）99% 只改 HTML 载荷——壳内热替换，**秒级到达，无需重装、无需重签、无需过审**。壳本身（exe/dmg/HAP）一年改不了几次，走安装包更新 + 鸿蒙走应用市场（AGC）。
3. **GitLab 一个项目承载全部**：代码仓库 + CI 构建 + Release 产物（安装包、载荷、manifest、签名、SHA256）+ `releases/permalink/latest/downloads/…` 永久链接作为**稳定更新源 URL**。同事拿到一个链接（或一个安装包）之后，永远不再需要找你要文件。
4. **"自动推送"的工程学定义**：壳在启动时与每 24 小时静默检查 manifest（2 秒超时，断网静默失败），配合"强制最低版本"字段——新版本实际到达时间 ≤ 24 小时，含缺陷修复的强制版不升级则不能用。企业内网场景下这是"推送"的正确形态，不需要也不应该做服务端长连接。

---

## 1. 需求变化与 v2 结论的更新

### 1.1 新需求改变了什么

| v2 文档的前提 | 本次需求带来的变化 |
|---|---|
| 纯网页形态，双击 HTML 即用 | 要求封装为 Windows / macOS / 鸿蒙三平台版本 |
| 更新检查若做，只能写在页面里 → 破坏零请求 | 更新检查移入**原生壳**，页面保持零请求 |
| 渠道讨论集中在生产云静态托管 / 对象存储 | 明确**优先公司 GitLab** 作为分发渠道 |
| 发版 = 群文件 / 共享盘，版本碎片是最大风险 | 要求**自动向已安装用户推送新版本**，即版本碎片问题要被系统性消灭 |

### 1.2 v2 两条"不建议"的重新评估

- **"不建议打包成 Electron"——维持否决，但换理由**。Electron 80–150 MB、自带 Chromium、需分平台打包与签名，这些批评仍然成立。本次改用 **Tauri v2**：系统 WebView、安装包 3–10 MB、Rust 壳极薄，正好匹配"无脆弱依赖"的要求（见 3.1）。
- **"不建议做自动更新检查"——结论修正**。v2 的理由是"检查必须写在页面里，产生出站请求"。壳/载荷分离后，检查发生在壳（原生进程）里，页面在处理文件期间依旧是零请求。**合规属性从"工具不联网"精化为"处理数据的代码不联网；联网的代码不碰数据"**——这句话建议写进后续的合规说明材料。

### 1.3 必须继承的 v2 资产

- **离线单文件 HTML 作为 P0 保底通道永久保留**（外勤、断网、站点/更新源故障）。
- CSP 思路延续：壳内 WebView 继续下发严格 CSP（`connect-src 'none'` 对页面部分），壳的更新请求发生在原生层，不受页面 CSP 约束，两层职责不混。
- 页头版本号 + 构建日期、发布时公布 SHA256 的做法保留，并升级为签名校验（见第 6 节）。

---

## 2. 核心架构决策：壳 / 载荷分离

```
┌─────────────────────────────────────────────────────────────────┐
│  同一个 GitLab 项目（单一事实源）                                  │
│  代码(tag) ──CI──▶ 载荷 脱敏工具.html ─┬─ sha256 ─┐              │
│                     壳安装包 exe/dmg/HAP ┤          │ minisign   │
│                                          manifest.json + .minisig│
│                                              │ Release（tag 触发）│
│                     permalink/latest/downloads/manifest.json     │
└──────────────────────────────────────────────┬──────────────────┘
                                               │ HTTPS（仅版本元数据+程序文件）
              ┌────────────────────────────────┼────────────────────────┐
              ▼                                ▼                        ▼
   ┌────────────────────┐         ┌────────────────────┐    ┌────────────────────┐
   │ Windows 壳          │         │ macOS 壳            │    │ 鸿蒙 HAP 壳         │
   │ Tauri v2 + WebView2 │         │ Tauri v2 + WKWebView│   │ ArkTS + ArkWeb      │
   │  ├ 更新器(原生)      │         │  ├ 更新器(原生)      │    │  ├ 更新器(原生)      │
   │  └ 系统 WebView ────┼─────────┼── 系统 WebView ─────┼───┼─ Web 组件           │
   │        ▲ 本地文件    │         │        ▲ 本地文件    │    │        ▲ 沙箱文件   │
   │        │            │         │        │            │    │        │            │
   │        └── 载荷 HTML（零网络请求，客户文件只在内存中处理）──────────────┘      │
   └────────────────────┘         └────────────────────┘    └────────────────────┘
```

三个理由：

1. **迭代节奏解耦**。该工具的真实迭代是"改规则、修缺陷"——载荷级变更。壳/载荷分离后，一次修复从提交到全员用上 = 打 tag → CI 出 Release → 用户下次打开应用自动拉取。**不重装、不重签、不过应用市场审核**。
2. **安全边界清晰**。能接触客户文件的代码（HTML 载荷）永远不联网；联网的代码（壳更新器）永远只能看到版本元数据和程序文件，物理上碰不到用户拖进来的文件。这个分离让合规论证变得非常干净。
3. **三平台共享同一套分发协议**。manifest + minisign 验签 + 原子替换，三个壳各实现一遍约 200 行原生代码，语义完全一致；GitLab 侧只有一套 Release 结构。

**版本号约定**：载荷沿用工具版本（v3.2 → 升级为 semver `3.2.0`，后续 `3.3.0`…）；壳独立版本 `1.x`（三平台同步）。manifest 同时携带两者。

---

## 3. 技术选型对比

### 3.1 封装技术（Windows / macOS）

| 方案 | 体积 | 依赖面 | 更新能力 | 鸿蒙复用 | 结论 |
|---|---|---|---|---|---|
| **Tauri v2**（Rust 壳 + 系统 WebView） | 安装包 3–10 MB | WebView2（Win10/11 已预装，Evergreen）/ WKWebView；Rust 依赖树小且锁定 | 自带 `tauri-plugin-updater`（minisign 验签），可选用；壳级更新用 | 有社区 OpenHarmony 移植（见 3.2） | **推荐** |
| Electron | 80–150 MB | 自带整个 Chromium，依赖树庞大 | electron-updater 成熟 | 无 | 否决：体积、依赖面、签名负担，v2 已论证 |
| 自写 WebView 壳（C#/WinUI、Swift/WKWebView） | 1–5 MB | 最小 | 更新器全部自写 | 无 | 备选：若安全部门对 Rust 工链敏感。代价是两套语言、两个更新器 |
| MSIX + App Installer | 5–10 MB | Win10 1709+ | `.appinstaller` 清单原生支持"启动时检查更新"，免写更新器 | 无 | Windows 备选；但仅覆盖 Windows 且要求签名证书，收益不抵额外概念 |
| PyInstaller / Node 打包 | 40–100 MB | 内置解释器 | 自写 | 无 | 否决：杀软误报率高、体积大 |
| 纯网页（不封装） | 0 | 0 | 站点刷新即新版 | 浏览器打开 | 不满足本次"三平台封装"需求；保留为第 7 节的并行通道 |

选 Tauri 的关键点：

- **不打包浏览器内核**——这正是"干净、无脆弱依赖"的落地：没有第二份需要跟进安全补丁的 Chromium。
- WebView2 在 Windows 10/11 上由系统更新维护（Evergreen），NSIS 安装器可内置 bootstralker 兜底。
- macOS 走 WKWebView：`crypto.subtle`、CompressionStream 在 Safari 16.4+ 可用 → **建议基线 macOS 13+**；10.13–12 可运行但 xlsx 功能按页面内既有逻辑降级提示（文本/CSV 不受影响）。
- 载荷在壳内经自定义协议（`http://localhost` / `tauri://`）加载——localhost 是安全上下文，`crypto.subtle` 可用，密码加密还原功能不受影响。

### 3.2 封装技术（鸿蒙）

先区分两个目标形态（第 9 节待决策项 ①）：

| 目标 | 形态 | 分发 | 评估 |
|---|---|---|---|
| **HarmonyOS NEXT 手机/平板/鸿蒙电脑（HarmonyOS 5）** | ArkTS 壳 + **ArkWeb**（Web 组件）加载内置 HTML 载荷，打 HAP | **AGC"企业内部应用"（In-House）通道**：需企业开发者账号 + 企业发布证书（华为文档：Releasing an In-House App, HarmonyOS 5 or Later / 申请企业应用发布证书，见附录） | **推荐主线**。HAP 不能自装自替换，但载荷热更新在 App 沙箱内完成，壳更新走 AGC 版本上架（应用市场可自动更新） |
| OpenHarmony 设备（开源鸿蒙 PC/工业终端，如有） | 同一 HAP；或 **Tauri 的 OpenHarmony 移植**（社区已跑通 ARM64：ohos_mqtt_client_tauri 等例证） | hdc 安装 / 内部渠道 | 备选。Tauri-ohos 属社区成熟度，除非确有此类设备，不作为主线 |

ArkWeb 技术要点与风险：

- ArkWeb 内核基于 Chromium（高于 CompressionStream 所需的 103），xlsx 读写理论上可用——**上线前真机验证一次**（第 9 节验证项 ②）。
- 载荷放 `resources/rawfile/`，Web 组件加载本地文件是官方支持路径；社区常见坑是路径与白屏（见附录论坛帖）。
- **关键风险：安全上下文**。若以资源协议加载导致 `isSecureContext === false`，`crypto.subtle` 不可用，密码加密还原失效。兜底方案：用 ArkWeb 的 `onInterceptRequest` 协议拦截，把本地文件以 `https://app.local/…` 形态供给 Web 组件，保证安全上下文。**这一点必须在第一台真机上第一个验证**。

### 3.3 分发渠道（更新源）对比

| 渠道 | 稳定 URL | 匿名下载 | 版本管理 | 结论 |
|---|---|---|---|---|
| **GitLab Releases + 永久链接** | `…/-/releases/permalink/latest/downloads/<filepath>`，GitLab 自动重定向到最新 Release 的资产（GitLab 官方文档，见附录） | 项目可见性设 Public + 仓库"仅成员" + Releases"有访问权者"，**不暴露源码且免登录下载**；若公司要求全站登录，退化为项目访问令牌（见 5.3） | tag = 版本，Release = 一次发布，天然带变更说明与回滚（老 tag 永久可下） | **推荐主渠道** |
| GitLab Generic Packages | API URL 需 token（CI 用 `JOB-TOKEN` 上传很方便） | 私有项目必须认证 | 好 | **作为产物的存储后端**，与上者组合使用（Release 资产链接指向 package） |
| GitLab Pages | 静态站 | 取决于实例是否开了 Pages 访问控制 | 手动维护 | 备选；多数自建实例 Pages 能力不一 |
| 对象存储 OSS/COS（v2 的 P2） | 自定义域名 | 可配 | 好 | v2 已论证，保留为 GitLab 不可用时的替代 |
| 自建 nginx 静态站（v2 的 P1） | 自定 | — | 手动 | 同上；且多一台要养的机器 |
| 群文件 / 共享盘（现状） | 无 | — | **发出去收不回，版本碎片** | 仅保留给离线 P0 包 |

选 GitLab 的决定性理由：**项目本来就要进 git**（v2 已指出当前目录不是 git 仓库、版本靠文件名区分）；代码、构建、发布、下载统计、权限在一个系统里闭环，且 `permalink/latest` 让客户端 URL 永不改变——这是自动更新链路里最值钱的一行。

### 3.4 更新机制对比

| 机制 | 说明 | 结论 |
|---|---|---|
| **壳内自研更新器 + manifest + minisign** | 启动/每 24h 拉 manifest → semver 比较 → 下载载荷 → 验签 + SHA256 → 原子替换 → 重载 WebView | **推荐**。三平台同语义，行为完全可控，代码量约 200 行/平台 |
| `tauri-plugin-updater` | 官方插件，minisign 验签，面向**壳安装包**整包更新 | 备选/增强：壳级更新（低频）时启用，与载荷热更新不冲突 |
| MSIX App Installer | Windows 原生更新清单 | 仅 Windows，弃 |
| 页面内检查更新 | 在 HTML 里 fetch 版本接口 | **仍然否决**：破坏载荷零请求属性，v2 的理由继续成立 |
| 服务端推送（WebSocket/长轮询） | 真推送 | 否决：为省 <24h 的延迟引入常驻连接与在线服务，收益不成比例 |

---

## 4. 推荐架构与更新流程

### 4.1 更新源数据结构（每个 GitLab Release 附带）

```
Release v3.3.0（tag 触发）
├── manifest.json                      ← 稳定入口：permalink/latest/downloads/manifest.json
├── manifest.json.minisig              ← manifest 本身的 minisign 签名
├── payload/desensitizer-3.3.0.html    ← 载荷（单文件 HTML，由 build.js 产出）
├── payload/desensitizer-3.3.0.html.minisig
├── win/desensitizer-setup-1.1.0.exe   ← Windows 壳（低频更新）
├── mac/desensitizer-1.1.0-aarch64.dmg
├── mac/desensitizer-1.1.0-x64.dmg
├── harmony/（HAP 走 AGC，不放 GitLab；此处放 AGC 内部应用页链接）
└── SHA256SUMS.txt
```

`manifest.json`（字段设计）：

```json
{
  "schema": 1,
  "publishedAt": "2026-11-12T10:00:00+08:00",
  "payload": {
    "version": "3.3.0",
    "url": "https://gitlab.example.com/audit-tools/desensitizer-app/-/releases/v3.3.0/downloads/payload/desensitizer-3.3.0.html",
    "size": 250112,
    "sha256": "<payload SHA256>",
    "signatureUrl": "…/-/releases/v3.3.0/downloads/payload/desensitizer-3.3.0.html.minisig",
    "notes": "修复客户名称误判边界；映射表导出增加 …"
  },
  "shell": {
    "version": "1.1.0",
    "minShell": "1.0.0",
    "downloads": {
      "windows-x86_64": "…/-/releases/permalink/latest/downloads/win/desensitizer-setup-1.1.0.exe",
      "darwin-aarch64": "…/-/releases/permalink/latest/downloads/mac/desensitizer-1.1.0-aarch64.dmg",
      "darwin-x86_64": "…/-/releases/permalink/latest/downloads/mac/desensitizer-1.1.0-x64.dmg",
      "harmonyos": "https://appgallery.huawei.com/… （AGC 企业内部应用页）"
    }
  },
  "mandatoryBelow": "3.2.1",
  "mandatoryReason": "低于 3.2.1 存在姓名漏脱缺陷，升级后方可继续使用"
}
```

两个细节是安全关键：

- **manifest 内的 URL 必须钉死到具体 tag（`/releases/v3.3.0/…`），不能用 `permalink/latest`**——防止"读到 v3.3 的 manifest、下到 v3.4 的文件"这类错位。
- manifest 与载荷**都要有 minisign 签名**：先验 manifest，再按 manifest 验载荷，形成链式校验（见第 6 节）。

### 4.2 客户端更新流程（三平台同语义）

```
应用启动 ──┬─ 同步：加载本地缓存载荷 → 立即可用（离线零等待）
           └─ 异步（2s 超时，失败静默）：GET permalink/latest/downloads/manifest.json
                ├─ 验 manifest.json.minisig（公钥编译进壳）──失败 → 放弃本次，用缓存
                ├─ semver(载荷) > semver(本地)？
                │    ├─ 否 → 结束
                │    └─ 是 → 下载载荷（大小校验 → SHA256 → minisign 验签）
                │              → 写临时文件 → 原子 rename 替换（保留 last-known-good 备份）
                │              → 提示"新版本 x.x.x 已就绪，重启生效"（处理中不打扰）
                ├─ semver(壳) > 本地壳 或 本地壳 < minShell？
                │    ├─ Windows/macOS：提示并给出 GitLab 下载链接（或走 tauri-plugin-updater）
                │    └─ 鸿蒙：提示并跳转 AGC 应用详情页
                └─ 本地载荷 < mandatoryBelow？→ 弹强制升级页，禁用处理功能（说明原因）
后台：每 24h 重复一次检查（应用运行期内）
```

失败与回滚：替换采用"临时文件 + rename"原子操作；新载荷首次启动若 WebView 加载失败，壳自动回退 last-known-good 并提示。**任何情况下用户都不会因为一次坏更新而不可用**。

---

## 5. 关键实现步骤

### 5.1 仓库与版本管理（半天）

```
git init；建议目录：
desensitizer-app/
├── app/            # 现有工具源码（index.html, core/, assets/, build.js, samples/, test/）
├── shells/
│   ├── tauri/      # Windows/macOS 壳（Rust + tauri.conf.json + 更新器模块）
│   └── harmony/    # ArkTS 壳（DevEco Studio 工程：EntryAbility + Web 组件 + 更新器）
├── scripts/        # release.sh：构建载荷 → minisign → 生成 manifest → 上传 → 建 Release
└── .gitlab-ci.yml
```

- tag 规范：`v3.3.0`（载荷版本）；壳变更随最近的载荷版本一起出，manifest 的 `shell` 字段如实反映。
- 生产目录卫生沿用 v2 结论：分发包不带 `samples/`、`test/`、`build.js`。

### 5.2 载荷构建与签名（1 天，含 build.js 扩展）

1. `build.js` 扩展：产物 HTML 头部注入 `__APP_VERSION__`、`__BUILD_DATE__`（页头展示"v3.3.0 / 2026-11-12 构建"）——用户报障时能说出确切版本。
2. 引入 [minisign](https://jedisct1.github.io/minisign/)（ed25519，单一二进制，无依赖）：
   - `minisign -G` 生成密钥对：**私钥**交给发布负责人存密码管理器（或离线 U 盘），**公钥**硬编码进三个壳；
   - `minisign -Sm payload.html manifest.json` 产出 `.minisig`。
   - Rust 侧用 `minisign-verify` crate 验签；鸿蒙侧用 `@ohos.security.cryptoFramework` 的 ed25519 或移植 minisign 验签逻辑（约百行）。
3. `SHA256SUMS.txt` 汇总，发布说明里同时贴明文，供手工核对（继承 v2 做法）。

### 5.3 GitLab 项目配置（半天）

1. 建项目（如 `audit-tools/desensitizer-app`），可见性按公司政策二选一：
   - **首选**：Project visibility = **Public**（公司 GitLab 通常仅内网/VPN 可达）+ Repository = Only Project Members + Releases = Everyone With Access —— 匿名可下载 Release 资产、看不到源码（GitLab 文档明确支持该组合，见附录）。
   - 若全站禁止 Public：退化为**项目访问令牌（read_api）嵌入壳配置**，令牌只读、仅授权此项目、每季度轮换；或加一层带认证的反向代理。需与 GitLab 管理员确认（第 9 节决策项 ③）。
2. Protected tags：`v*` 仅 Maintainer 可推——发布权收口。
3. CI 产物上传用 Generic Packages（`JOB-TOKEN` 认证），Release 资产链接指向 package URL，并为 manifest/载荷/安装包设置 `filepath`（`/manifest.json`、`/payload/…`）以激活永久链接。
4. 确认自建 GitLab 版本 ≥ 15.2（`permalink/latest` 的引入版本；更老版本用"固定 tag URL + 客户端先查 Releases API"兜底）——第 9 节验证项 ④。

### 5.4 Windows 壳（Tauri，2–3 天）

- `tauri.conf.json` 要点：`bundle.targets = ["nsis"]`；`windows.webviewInstallMode = downloadBootstrapper`（兜底未装 WebView2 的机器）；CSP 沿用严格策略；禁用不需要的 Capabilities。
- 更新器：Rust 模块实现 4.2 流程（`reqwest` + `minisign-verify` + 原子替换）；载荷存 `%APPDATA%`，首次启动从内置资源释放。
- 签名：用公司代码签名证书对 exe 签名（signtool）；**若无证书**：首发时 SmartScreen 会告警，靠"固定链接下载 + 内部公告说明 + 文件 SHA256 核对页"过渡，并推动采购 OV 证书（第 9 节决策项 ④）。

### 5.5 macOS 壳（Tauri，2–3 天）

- 出 universal dmg（aarch64 + x64）。
- 签名与公证：申请公司 Apple Developer Program（组织账号，约 ¥688/年）→ Developer ID 签名 + `notarytool` 公证。这是"同事双击即开、更新无告警"的唯一正路。
- 过渡期（账号未批）：ad-hoc 签名 + 使用说明写明"首次右键→打开"；注意**壳内热更新不经过浏览器下载，Gatekeeper 拦截主要发生在首次安装**，后续载荷热替换无此摩擦。

### 5.6 鸿蒙壳（ArkTS + ArkWeb，1–2 周，含验证）

- DevEco Studio 工程：`Web({ src: 'https://app.local/index.html', controller })` + `onInterceptRequest` 把 `app.local` 映射到沙箱内载荷文件（首启从 `$rawfile` 释放）——保证安全上下文（3.2 的关键风险项）。
- 更新器：`@ohos.net.http` 拉 manifest → `@ohos.security.cryptoFramework` 验签 → 沙箱内原子替换 → `controller.refresh()`。
- 壳级更新：manifest 的 `shell.harmonyos` 指向 AGC 页面，应用内引导跳转；实际安装走应用市场。
- 分发：企业开发者账号 → AGC 申请企业发布证书 → In-House 上架（HarmonyOS 5+ 支持该通道，流程细节以华为文档为准，见附录；审批周期是本平台最大不确定项，第 9 节决策项 ②）。

### 5.7 更新器实现要点（跨平台通用伪代码）

```
fn check_update():
  m = fetch(MANIFEST_URL, timeout=2s)          # 失败 → return（离线可用的前提）
  verify(m.body, MINISIGN_PUBKEY, m.sig)       # 失败 → return
  if semver_lt(m.mandatoryBelow, local.payload): lock_ui(m.mandatoryReason)
  if semver_gt(m.payload.version, local.payload):
    p = fetch(m.payload.url)                   # URL 钉死 tag，见 4.1
    assert p.len == m.payload.size
    assert sha256(p) == m.payload.sha256
    verify(p, MINISIGN_PUBKEY, fetch(m.payload.signatureUrl))
    tmp = write_temp(p); backup(current); rename(tmp → current)
    notify("新版本已就绪，重启后生效")
```

### 5.8 CI 流水线（`.gitlab-ci.yml` 骨架）

```yaml
stages: [build, upload, release]
variables: { PKG: "${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/packages/generic/desensitizer" }

build-payload:            # 任意 docker runner
  stage: build
  image: node:22-alpine
  rules: [ { if: '$CI_COMMIT_TAG' } ]
  script:
    - apk add --no-cache minisign
    - cd app && node build.js --out "desensitizer-${CI_COMMIT_TAG#v}.html"
    - echo "$MINISIGN_KEY" > /tmp/minisign.key        # CI/CD protected+masked 变量（file 型）
    - minisign -Sm "desensitizer-${CI_COMMIT_TAG#v}.html" -s /tmp/minisign.key
    - scripts/gen-manifest.py > manifest.json && minisign -Sm manifest.json -s /tmp/minisign.key
    - shasum -a 256 * > SHA256SUMS.txt
  artifacts: { paths: [app/out/], expire_in: 1 week }

upload:
  stage: upload
  image: curlimages/curl
  rules: [ { if: '$CI_COMMIT_TAG' } ]
  script:
    - for f in app/out/*; do curl -sSf --header "JOB-TOKEN: $CI_JOB_TOKEN" --upload-file "$f" "$PKG/${CI_COMMIT_TAG#v}/$(basename $f)"; done

release:
  stage: release
  image: registry.gitlab.com/gitlab-org/cli:latest
  rules: [ { if: '$CI_COMMIT_TAG' } ]
  script:
    - glab release create "$CI_COMMIT_TAG" --name "脱敏工具 ${CI_COMMIT_TAG#v}" --notes-file app/out/notes.md
        --assets-links "$(scripts/assets-links.json)"   # 每个 filepath 落位 → 激活 permalink
```

壳安装包（exe/dmg/HAP）低频变更：一期允许"本地构建 + 手工上传到 Release"（受 Protected tags 保护）；二期再纳入 windows/macOS runner 全自动。**不要为壳的 CI 化阻塞整条链路**——载荷热更新才是高频价值所在。

---

## 6. 安全性与干净性设计

### 6.1 完整性与来源校验链（一条链到底）

```
git tag（Protected，仅 Maintainer）
  → CI 在 tag 上构建（可复现：同一 tag 同一产物）
    → minisign 私钥签名 manifest + 载荷（私钥离线保管，不入仓库）
      → 客户端壳内置公钥 → 逐级验签后才落地
        → 原子替换 + last-known-good 备份（坏更新不可 brick）
```

- 即使更新源（GitLab）被入侵或中间人篡改，**没有私钥就无法通过客户端验签**——这是比 HTTPS 更强一层的保证。
- 公钥轮换：新公钥需随壳更新发布，manifest 预留 `pubkeyVersion` 字段（预留，暂不启用双钥并存，避免过度设计）。

### 6.2 依赖面清单（"无脆弱依赖"的逐项落实）

| 层 | 依赖 | 状态 |
|---|---|---|
| 载荷 | **0 运行时依赖**（v2 已实测：无 CDN/字体/统计/网络调用） | 维持，CI 断言外部引用数为 0 |
| Tauri 壳 | Rust + `tauri`/`wry`/`reqwest`/`minisign-verify`，`Cargo.lock` 锁死 | 依赖树小，可 `cargo audit` 进 CI |
| WebView | WebView2（系统更新维护）/ WKWebView（系统维护） | **不自带浏览器内核，无第二份要打补丁的 Chromium** |
| 鸿蒙壳 | ArkTS 标准库 + `@ohos.net.http` + `@ohos.security.cryptoFramework` | 系统自带，无第三方依赖 |
| 构建 | Node（仅 build.js）、minisign、CI 镜像 digest 锁定 | 构建期依赖不进入分发物 |

### 6.3 平台签名与"首次打开"体验

| 平台 | 签名 | 未达成时的表现与对策 |
|---|---|---|
| Windows | 公司代码签名证书（signtool） | SmartScreen 告警 → 固定链接 + SHA256 公示过渡；推动采购证书 |
| macOS | Apple Developer ID + 公证 | 未公证 → "右键→打开"写进使用说明；壳更新不触发新告警 |
| 鸿蒙 | AGC 企业发布证书（In-House） | 无签名无法分发，该证书是鸿蒙侧前置条件 |

### 6.4 合规叙事的延续与强化

- **处理数据的代码不联网**：载荷 CSP 依旧 `connect-src 'none'`，处理文件期间 Network 面板为空——v2 最值钱的合规自证能力原样保留。
- **联网的代码不碰数据**：壳更新器只接触 manifest/载荷/签名文件，物理上没有通路触达用户拖入的文件（更新器代码可公开审计）。
- 无客户端埋点；采用情况用 GitLab Release 下载量与 AGC 后台数据观察，不新增个人信息处理行为。

---

## 7. 与既有通道的并行关系

| 通道 | 角色 | 变化 |
|---|---|---|
| 三平台原生应用（本方案） | 主通道：日常使用 + 自动更新 | 新增 |
| 离线单文件 HTML（P0） | 保底：外勤/断网/更新源故障 | **永久保留**，随每次 Release 同步产出 |
| 生产云静态站点（v2 的 P1/P2） | 可选：免安装入口 | 若已建可继续；未建不阻塞本方案 |
| 群文件/共享盘 | 退役 | 停止在群里发新包，只发"下载页"链接 |

---

## 8. 实施路线

| 阶段 | 内容 | 工期 | 交付标志 |
|---|---|---|---|
| 0 | git 仓库化 + GitLab 项目 + 可见性配置 + CI 出载荷 Release（含签名与 manifest） | 2–3 天 | permalink/latest/downloads/manifest.json 可匿名访问且验签通过 |
| 1 | Windows 壳 + 更新器（先覆盖用户最多的平台） | 2–3 天 | 旧载荷在装机上自动升到新载荷 |
| 2 | macOS 壳（universal）+ 签名公证推进 | 2–3 天（账号审批另计） | dmg 分发 + 热更新通过 |
| 3 | 鸿蒙壳 + AGC 企业证书申请（**与阶段 1 并行启动申请**） | 1–2 周（审批主导） | HAP In-House 上架 + 真机验证（安全上下文/xlsx） |
| 4 | 全员推广：下载页一个链接；旧版本强制升级一轮（针对 ≤3.1 的缺陷版） | — | manifest `mandatoryBelow` 生效 |

关键提醒：**AGC 企业证书与 Apple 开发者账号是两条外部审批链，第 1 天就发起申请**，其余工作与其并行。

---

## 9. 风险与待决策/待验证事项

决策项（需公司层面确认）：

1. **"鸿蒙"的目标设备形态**：HarmonyOS NEXT 手机/平板为主，还是含鸿蒙电脑/OpenHarmony 设备？决定 3.2 的主线与备选是否对调。
2. **AGC 企业开发者账号 + 企业发布证书**能否申请通过（审批主体、周期）——鸿蒙侧唯一硬前置。
3. **公司 GitLab 的可见性政策**：允许 Public（内网）项目吗？决定 5.3 走匿名下载还是令牌方案；顺带确认 GitLab 版本 ≥ 15.2。
4. **两项采购/申请**：Windows 代码签名证书、Apple Developer Program 组织账号——预算与主体。

验证项（实施第一周内在真机完成）：

1. ArkWeb `onInterceptRequest` 方案下 `isSecureContext === true`、`crypto.subtle` 可用（鸿蒙侧第一优先级）。
2. ArkWeb 下 xlsx（CompressionStream）真机跑通。
3. WKWebView（macOS 13+ 与 12 各一台）crypto/xlsx 行为符合预期降级。
4. GitLab `permalink/latest` 在自建实例上的重定向与匿名下载实测。

主要风险与对策：

| 风险 | 对策 |
|---|---|
| AGC 审批周期不可控 | 阶段 1/2 不等鸿蒙；鸿蒙用户过渡期用离线 HTML + 浏览器兜底 |
| Apple 账号/公证未就绪 | ad-hoc + 右键打开过渡；壳更新无 Gatekeeper 新摩擦 |
| Tauri-ohos 社区移植不成熟 | 主线本就是 ArkTS 原生壳，不依赖该移植 |
| 私钥管理不当 | 私钥离线保管、不入 CI 明文；CI 变量 protected+masked；泄露即换钥并发壳 |

---

## 附：本次调研来源

- Tauri v2 已有 OpenHarmony 移植实践（ARM64 设备跑通）：[ohos_mqtt_client_tauri（AtomGit, OpenHarmonyPCDeveloper）](https://atomgit.com/OpenHarmonyPCDeveloper/ohos_mqtt_client_tauri)、[TauriTavern OpenHarmony 开发说明](https://github.com/darkatse/tauritavern/blob/fff9af0333be97697be2313981699ab0ce35c236/docs/OpenHarmonyDevelopment.md)
- GitLab Releases 永久链接与资产下载：[Releases | GitLab Docs](https://docs.gitlab.com/18.11/user/project/releases/)、[Release fields（downloads:filepath、generic packages、匿名下载可见性组合）](https://docs.gitlab.com/18.11/user/project/releases/release_fields/)
- 华为 AGC 企业内部应用通道：[Releasing an In-House App (HarmonyOS 5 or Later)](https://developer.huawei.com/consumer/jp/doc/app/agc-help-inhouse-0000002281532696)、[申请企业应用发布证书](https://developer.huawei.com/consumer/cn/doc/doccenter-getting-started/agc-help-enterprise-cert-0000002248177978)、[开放式测试](https://developer.huawei.com/consumer/cn/doc/AppGallery-connect-Guides/agc-betatest-release-0000001071228673)
- ArkWeb 本地资源加载的常见问题：[华为开发者论坛：Web 组件加载本地离线资源](https://developer.huawei.com/consumer/cn/forum/topic/0203223572311373061?fid=0109140870620153026)、[ArkWeb 内核讨论](https://developer.huawei.com/consumer/cn/forum/topic/0207166784994433770)
- minisign：[jedisct1/minisign](https://jedisct1.github.io/minisign/)
- v3.2 产物实测数据（体积/网络调用/安全扫描基线）：沿用《分发与部署方案对比.md》附录。
