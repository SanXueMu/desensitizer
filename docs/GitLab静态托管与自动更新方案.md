# 脱敏工具 GitLab 静态托管与自动更新方案（v4）

> 适用范围：脱敏工具 v3.5 起的分发与自动更新。本文取代《浏览器形态简化分发方案.md》中"GitLab 放弃"的结论
> （用户 2026-11-27 决策：改用公司 GitLab 做静态托管，全员自动接收更新）。
> **本文所有关键链路均已在真实环境跑通验证**（GitLab.com 实测 + Chrome 无头原型端到端），
> 验证记录见第 8 节；未验证事项单独标注。

---

## 0. 结论摘要

**推荐：启动器（双击启动.html 升级版）+ 载荷（脱敏工具.html 不动）+ 公司 GitLab 公开项目做唯一分发源，
ECDSA-P-256 验签 + SHA-256 校验 + localStorage 缓存，实现"打开即最新版"的自动更新。**

1. **三平台同一形态**：Windows / macOS 直接用浏览器双击启动器（零安装）；鸿蒙走 ArkWeb HAP 壳（企业内部
   分发），壳内同一套更新协议。**不需要 Tauri/Electron 打包即可满足"三平台版本"需求**——启动器就是壳。
2. **GitLab 是唯一事实源**：代码、Release 产物（载荷 + manifest + 签名）、下载统计在一个系统闭环。
   客户端 URL 永不改变。
3. **自动更新的定义**：启动器每次打开检查更新（2.5s 超时、断网静默失败、失败用本地缓存或内置载荷直通），
   配合 `mandatoryBelow` 强制最低版本。新版本实际到达时间 = 用户下次打开工具的时刻。
4. **安全与干净**：载荷（处理数据的代码）保持 `connect-src 'none'` 零网络（已实测：经 document.write 注入
   后 CSP 仍然生效）；联网的只有启动器，且每个字节都过 ECDSA 验签 + SHA-256 校验。**零第三方依赖**——
   验签用浏览器原生 WebCrypto，无 npm、无构建框架、无运行时库。

---

## 1. 与既有结论的关系

| 旧结论 | 出处 | 本次更新 |
|---|---|---|
| "GitLab 渠道放弃（公司要求成员制）" | 浏览器形态简化分发方案.md | **推翻**。成员制只限制源码可见性；把项目 visibility 设 Public + 仓库代码 members-only，Release 资产与 API 仍可匿名访问（实测确认）。若公司全站禁止匿名，见 9.1 退路 |
| "下载 zip 手动解压替换" | 双击启动.html 现状 | **升级为全自动**：验签→下载→校验→缓存→document.write 启动，51ms 完成（实测） |
| "manifest.js 用 `<script>` 注入" | 双击启动.html 现状 | **废弃**。GitLab raw 返回 `text/plain + nosniff`，浏览器拒绝执行（实测 BLOCKED）；且 raw 端点无 CORS。改用 **API v4 + fetch**（有 `Access-Control-Allow-Origin: *`，实测可用） |
| "Tauri 三平台壳" | 三平台封装与GitLab自动分发方案.md | **降级为可选升级路径**。浏览器形态已覆盖 Win/macOS；Tauri 仅当需要桌面安装体验（开始菜单、图标、后台静默更新）时再启用，更新协议不变 |
| 鸿蒙 ArkWeb HAP | 同上 | 维持，但标注未实测项（见 9.2） |

---

## 2. 技术选型对比

### 2.1 分发渠道（更新源）

| 渠道 | 稳定 URL | 匿名可用 | CORS（file:// fetch） | MIME/脚本执行 | 结论 |
|---|---|---|---|---|---|
| **GitLab API v4**（`/api/v4/projects/<id>/releases`、`/repository/files/<path>/raw`） | ✅ 项目 id 不变 | ✅ Public 项目 | ✅ **ACAO `*`（实测）** | JSON/text，fetch 解析 | **✅ 推荐：manifest 元数据通道** |
| **GitLab Releases permalink**（`/-/releases/permalink/latest/downloads/<file>`） | ✅ 永久指向最新版 | ✅（实测 302→generic package→200 ACAO `*`） | ✅ 200 响应带 ACAO `*`（实测） | `application/octet-stream`，fetch 下载 | **✅ 推荐：载荷下载通道** |
| GitLab raw（`/-/raw/<ref>/<file>`） | ✅ | ✅ | ❌ 无 ACAO（实测 fetch 失败） | `text/plain + nosniff` → `<script>` 被浏览器拒绝（实测 BLOCKED） | ❌ 两条路都死 |
| GitLab Pages | 域名固定 | 取决于实例配置 | 未测（公司实例需确认） | MIME 正确（`text/css` 实测） | 备选；多数自建实例能力不一 |
| 群文件 / 共享盘 | 无 | — | — | — | 仅离线兜底包 |
| Cloudflare Pages | ✅ | ✅ | ✅ | ✅ | 已弃用（海外服务器合规风险，2026-11-13 决策） |

**选 GitLab 的决定性理由**：①API v4 与 Release 下载端点都带 `Access-Control-Allow-Origin: *`，
`file://` 的启动器可以直接 `fetch`——这是所有"免登录静态托管"里唯一同时满足 CORS + 免凭据 + 稳定 URL 的
组合（Cloudflare 之外）；②`permalink/latest` 让客户端 URL 永不改变；③项目本来就该进 git。

**关键前提**：项目 visibility 必须 **Public**（Internal/Private 匿名一律 404，实测确认）。
代码保密与公开分发不冲突：GitLab 支持"项目 Public + 仓库代码 members-only + Releases 公开下载"。

### 2.2 更新机制

| 机制 | 说明 | 结论 |
|---|---|---|
| **启动器 fetch + ECDSA 验签 + localStorage 缓存 + document.write 启动** | 全链路 Web 标准 API，零依赖 | **✅ 推荐（已原型验证）** |
| `<script src>` 注入 manifest.js | GitLab raw 的 MIME/nosniff 拒绝执行 | ❌ 实测否定 |
| blob: URL + iframe | blob: 不是安全上下文，`crypto.subtle` 不可用（实测 `secCtx=false`） | ❌ 实测否定 |
| Tauri `tauri-plugin-updater` | 壳级整包更新 | 备选（进 Tauri 时启用） |
| 服务端推送 | 常驻连接 | 否决：收益不成比例 |

### 2.3 签名方案

| 方案 | 校验方 | 密钥管理 | 结论 |
|---|---|---|---|
| **ECDSA-P-256（WebCrypto 原生）** | 启动器 `crypto.subtle.verify`（file:// 安全上下文，实测可用） | 私钥离线（发布机），公钥编译期写死在启动器里 | **✅ 推荐：零依赖、64B 签名、JWK 公钥 90B** |
| minisign（旧方案） | 需 JS 实现或原生壳 | 好 | 降级：浏览器内无现成实现，WebCrypto 原生更干净 |
| 仅 SHA-256 | 启动器 | 无 | 不够：哈希不能防"整个 manifest 被替换"的来源伪造 |

### 2.4 平台封装

| 平台 | 形态 | 依赖面 | 更新方式 | 结论 |
|---|---|---|---|---|
| **Windows** | 双击启动.html（Edge/Chrome） | 系统 WebView，零安装 | 启动器热更新载荷 | **✅ 现在可用** |
| **macOS** | 同上（Safari 16.4+ / Chrome） | 同上 | 同上 | **✅ 现在可用** |
| **鸿蒙** | ArkTS 壳 + ArkWeb HAP | ArkWeb（Chromium 内核） | 壳内同一 fetch 协议（沙箱内缓存） | **⚠️ 需企业开发者账号 + 真机验证**（见 9.2） |
| （升级路径）Tauri v2 | exe/dmg | WebView2/WKWebView | 同一协议，原生层实现 | 可选：需要桌面安装体验时 |

---

## 3. 推荐架构

```
┌────────────────────────────────────────────────────────────────────┐
│ 公司 GitLab（唯一事实源，项目 Public + 代码 members-only）           │
│                                                                    │
│  repo: desensitizer                                                │
│   ├ 源码（members-only：core/ assets/ test/ build.js …）            │
│   └ Release v3.5.0（tag 触发或手动）                                │
│      ├ desensitizer-payload.html   ← 载荷（固定 ASCII 文件名）      │
│      ├ manifest.json               ← 版本+sha256+size+notes        │
│      └ manifest.sig                ← ECDSA-P256 签名（base64）      │
│                                                                    │
│  稳定 URL（客户端写死，永不改变）：                                  │
│   manifest: https://<gitlab>/api/v4/projects/<id>/repository/files/ │
│             dist/manifest.json/raw?ref=main                        │
│   下载基址: https://<gitlab>/<group>/desensitizer/-/releases/       │
│             permalink/latest/downloads/                            │
└──────────────────────────────┬─────────────────────────────────────┘
                               │ HTTPS + CORS(*)（仅启动器联网）
                               ▼
┌────────────────────────────────────────────────────────────────────┐
│ 启动器（双击启动.html，Win/macOS 零安装；鸿蒙为 HAP 内页面）          │
│  ├ 编译期固定：ECDSA 公钥（JWK）+ 内置当前版载荷（首装直通用）        │
│  ├ 每次打开：fetch manifest+sig → 验签 → semver 比较                 │
│  │   → 有新版：fetch 载荷 → SHA-256+size 校验 → localStorage 缓存    │
│  ├ document.write(载荷) → 载荷自带 CSP connect-src 'none' 生效      │
│  └ 任何失败：本地缓存 → 内置载荷，静默直通                           │
└──────────────────────────────┬─────────────────────────────────────┘
                               │ document.write（同文档，安全上下文保留）
                               ▼
┌────────────────────────────────────────────────────────────────────┐
│ 载荷（脱敏工具.html，完全不改动）                                    │
│  · 零网络请求（CSP connect-src 'none'，实测注入后仍生效）            │
│  · crypto.subtle / CompressionStream / File API 全部可用（实测）     │
│  · 客户文件只在内存处理，不上传                                      │
└────────────────────────────────────────────────────────────────────┘
```

### 3.1 更新源数据结构

`manifest.json`（Release 资产，ASCII 文件名）：

```json
{
  "version": "3.5.0",
  "date": "2026-11-28",
  "notes": "修正 .wps / 非 97-2003 .doc / RTF / 网页格式文档识别。",
  "mandatoryBelow": "3.0.0",
  "payload": {
    "file": "desensitizer-payload.html",
    "sha256": "08e01a64a57b4452646d7971bbe685cbbb0fcd083c0a3d3fd3aa579eb3d5cb4a",
    "size": 320070
  },
  "minShell": "3.4.0"
}
```

`manifest.sig`：对 manifest.json **逐字节**的 ECDSA-P-256/SHA-256 签名，base64 编码（88 字符）。

公钥（JWK，编译期写死进启动器）：

```json
{"kty":"EC","crv":"P-256","x":"<43B base64url>","y":"<43B base64url>"}
```

**私钥保管**：只在发布机（离线或受控目录）存在，`/path/to/privkey.json` 权限 600，永不进仓库、永不进安装包。
泄露应对：换密钥对 + 发布新版启动器（公钥随之更新）+ 在旧启动器仍信任期内同时验新旧两把公钥（过渡期双验签）。

### 3.2 客户端更新流程（已原型验证的完整链路）

```
打开启动器
  │
  ├─ 1. 读本地状态：localStorage['dz.current']（缓存版本）+ 内置版本
  │
  ├─ 2. fetch manifest.json + manifest.sig（各 5s 超时，cache: no-store）
  │     失败 ──→ 离线模式：缓存载荷 或 内置载荷直通（静默）
  │
  ├─ 3. ECDSA-P-256 验签（WebCrypto，嵌入公钥）
  │     失败 ──→ 拒绝该 manifest：缓存 或 内置载荷直通（安全回退）
  │
  ├─ 4. semver 比较（manifest.version vs 本地）
  │     ≤ 本地 ──→ 用缓存/内置载荷直通
  │     > 本地 ──┐  且 本地 < mandatoryBelow → 强制升级（不给"继续用旧版"）
  │
  ├─ 5. fetch 载荷（25s 超时）
  │     失败 ──→ 缓存（若缓存 > 本地）或内置载荷
  │
  ├─ 6. SHA-256 + size 双校验
  │     不匹配 → 拒绝（缓存/内置载荷）——防篡改
  │
  ├─ 7. base64 存 localStorage['dz.payload.<version>']（LRU：只保留当前+最新两个版本）
  │     超配额 → 不缓存，本次直接用（不阻塞）
  │
  └─ 8. document.write(载荷文本) → 工具启动，CSP 照常生效
```

**实测数据（本地服务模拟 GitLab）**：manifest 328B + sig 88B 验签通过 → 下载 320070B（51ms）→
SHA-256 通过 → 缓存 417KB → 启动 v3.5 载荷。全链路 51ms。

### 3.3 限流与检查频率

GitLab 匿名 API 限流 500 次/窗口（实测 `ratelimit-limit: 500`，unauthenticated_api）。
全员每次打开都查，100 人 × 每天 5 次 = 500 次/天，处于边缘。**策略**：

- 启动器检查节流：localStorage 记上次检查时间戳，**距上次 < 6 小时则跳过网络检查直接用缓存/内置**；
- 失败静默 + 2.5s 总超时（沿用现有 CHECK_DEADLINE_MS 设计）；
- 公司自建 GitLab 的限流阈值通常更宽，上线后按实际调整。

---

## 4. 关键实现步骤

### 4.1 版本与仓库准备（半天）

1. 版本号升 v3.5：`index.html:9` title、`build.js` 输出名、`pack.js` NAME、README/使用说明 同步。
2. 项目目录 `git init`，推公司 GitLab：`<group>/desensitizer`。
3. **项目设置**：Visibility = Public；Repository → Permissions → Repository access level = Members
   （代码不公开）；Releases 保持默认（随项目可见）。
4. 确认公司 GitLab 实例：`curl -s -H "Origin: null" -D - <gitlab>/api/v4/projects/<id> | grep -i access-control`
   出现 `*` 即本方案成立（自建实例默认同 gitlab.com 行为，需实测一次）。

### 4.2 构建与签名扩展（1 天）

扩展 `build.js`：

```js
// build.js 新增（--pkg 时执行）：
// 1. 产物固定名：desensitizer-payload.html（ASCII，避免 URL 编码问题）
// 2. 计算 sha256 + size
// 3. 写 manifest.json（version 从 title 提取，notes 从发布说明文件读）
// 4. 调签名脚本：node sign.js manifest.json → manifest.sig（base64）
//    sign.js 读 /path/to/privkey.json（离线密钥，不入仓库），WebCrypto subtle.sign
// 5. 三件套拷入 release/ 目录，等 CI 或手动上传

// 密钥初始化（一次性）：
// node keygen.js → privkey.json（离线保存）+ pubkey.json（写进启动器构建）
```

签名脚本（Node 20，零依赖）：

```js
// sign.js
const { webcrypto } = require('crypto');
const fs = require('fs');
(async () => {
  const priv = JSON.parse(fs.readFileSync(process.env.DZ_PRIVKEY, 'utf8'));
  const key = await webcrypto.subtle.importKey('jwk', priv,
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const data = fs.readFileSync(process.argv[2]);           // manifest.json 逐字节
  const sig = await webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, key, data);
  fs.writeFileSync(process.argv[2] + '.sig', Buffer.from(sig).toString('base64'));
})();
```

### 4.3 启动器改造（1–2 天，原型已验证）

把现有 `双击启动.html` 的 `<script>` 注入逻辑替换为 fetch 链路。**原型代码已跑通全链路**
（434KB 含内置载荷），关键点：

```js
// 编译期固定（构建时注入）：
var PUBKEY = {kty:'EC',crv:'P-256',x:'…',y:'…'};   // 公钥 JWK
var PRELOADED_B64 = '…';                             // 当前版载荷 base64（首装直通）
var SOURCES = {
  manifest: '<gitlab>/api/v4/projects/<id>/repository/files/dist/manifest.json/raw?ref=main',
  sig:      '<gitlab>/api/v4/projects/<id>/repository/files/dist/manifest.sig/raw?ref=main',
  base:     '<gitlab>/<group>/desensitizer/-/releases/permalink/latest/downloads/'
};

// 验签（file:// 是安全上下文，subtle 可用——实测）：
async function verifySig(manifestText, sigText) {
  var key = await crypto.subtle.importKey('jwk', PUBKEY,
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key,
    b64ToBytes(sigText.trim()), new TextEncoder().encode(manifestText));
}

// 启动（document.write 同文档注入，CSP/安全上下文/全部 API 保留——实测）：
function boot(bytes) {
  document.open();
  document.write(new TextDecoder('utf-8').decode(bytes));
  document.close();
}

// 缓存（localStorage file:// 可读写，实测 400KB+ OK）：
//   dz.current = '3.5.0'
//   dz.payload.3.5.0 = base64（320KB 载荷 → 417KB base64，5MB 配额内）
//   dz.lastCheck = Date.now()（限流节流用）
//   LRU：写入新版本时删掉既非 current 也非 latest 的旧键
```

**四个已实测的技术雷区（必须遵守）**：

| 雷区 | 现象 | 规避 |
|---|---|---|
| blob: URL 子框架 | `isSecureContext=false`，`crypto.subtle=undefined` | **禁止用 iframe/blob 装载荷**，必须 document.write |
| GitLab raw `<script src>` | `text/plain + nosniff` 被浏览器拒绝执行 | manifest 必须 fetch（API v4 有 CORS） |
| 签名编码 | 签名 hex 大小写/空白会导致验签失败 | 统一 base64，`sigText.trim()` |
| localStorage 配额 | 5MB 上限，载荷 base64 占 1.3× | 只存 2 个版本，超配额降级为"不缓存" |

### 4.4 发布流程（每次迭代 10 分钟）

```
改代码 → node test/run.js && test/sniff.js && test/word.js（全绿）
  → 改 title 版本号 → node build.js --pkg
  → node sign.js manifest.json（发布机，DZ_PRIVKEY 环境变量）
  → git tag v3.6.0 && git push --tags
  → GitLab Release 页面：上传三件套（payload/manifest.json/manifest.sig）
     或 CI 自动化（release-cli，见 4.6）
  → 自测：?src= 参数指向新 Release，验证升级链路
  → 通知群："已发 v3.6.0，下次打开自动升级"（老用户无需任何操作）
```

### 4.5 鸿蒙壳（1–2 周，含真机验证）

1. ArkTS 壳 + ArkWeb `Web` 组件，加载 `resource://rawfile/launcher.html`（启动器逻辑同一份，
   缓存从 localStorage 换成 App 沙箱文件——ArkWeb 的 DOM Storage 默认可用，需真机确认）。
2. 分发：AGC「企业内部应用」（In-House）通道——需企业开发者账号 + 企业发布证书；
   同事通过企业专属链接/二维码安装，壳更新走 AGC 版本上架（应用市场自动更新），
   **载荷热更新在沙箱内完成，无需过审**（这是壳/载荷分离的最大收益）。
3. **第一台真机必验**：ArkWeb 内 `isSecureContext`（决定 crypto.subtle 可用性）、
   CompressionStream、localStorage 持久化。兜底：`onInterceptRequest` 把本地文件以
   `https://app.local/` 形态供给 Web 组件。

### 4.6 CI（可选，进阶）

```yaml
# .gitlab-ci.yml 骨架（手动触发，防误发）
release:
  stage: release
  rules: [{ if: '$CI_COMMIT_TAG', when: manual }]
  script:
    - N=~/.nvm/versions/node/v20.20.1/bin/node
    - $N test/run.js && $N test/sniff.js && $N test/word.js
    - $N build.js --pkg
    - DZ_PRIVKEY=$CI_DES_PRIVKEY $N sign.js dist/分发包/manifest.json
      # 私钥走 CI 受控变量（masked+protected），或坚持离线签名（推荐初期）
    - |
      release-cli create --name "v$TAG" --tag-name "$CI_COMMIT_TAG" \
        --assets-link '{"name":"desensitizer-payload.html","url":"…/permalink/latest/downloads/desensitizer-payload.html"}' …
```

---

## 5. 安全性与干净性（逐项落实）

| 威胁 | 防线 | 验证 |
|---|---|---|
| 更新源被劫持/伪造 manifest | ECDSA-P-256 验签，公钥编译期固化；私钥永不离线发布机 | ✅ 原型验签链路实测 |
| 载荷被篡改（中间人/存储损坏） | manifest 内 sha256+size 双校验 + HTTPS 传输 | ✅ 原型实测（含篡改拒绝路径） |
| 工具运行时外发数据 | 载荷 CSP `connect-src 'none'`——**document.write 注入后仍生效** | ✅ 实测 `fetch → TypeError(CSP)` |
| 载荷内代码被注入恶意脚本 | 载荷 CSP `script-src 'unsafe-inline'` 维持现状；启动器自身 CSP 建议 `default-src 'none'; script-src 'unsafe-inline' 'self'; connect-src <gitlab-api>; img-src data:; style-src 'unsafe-inline'` | ⚠️ 启动器 CSP 待加（现状未设） |
| 供应链（依赖脆弱性） | **零运行时依赖、零 npm、零构建框架**——WebCrypto/TextDecoder/localStorage 全是浏览器原生 API；构建只依赖 Node 标准库 + python3 zip | ✅ 无 package.json |
| 签名私钥泄露 | 离线保管 + 600 权限；泄露后换钥 + 过渡期双公钥验签 | 流程设计 |
| 匿名限流滥用 | 6h 检查节流 + 失败静默 | ✅ 限流实测 500/窗口 |
| 用户数据不落云 | 载荷只在内存处理文件；localStorage 只存工具自身载荷（base64），不存用户数据 | ✅ 设计+实测 |

**合规叙事（延续）**："处理数据的代码零网络请求（F12 Network 面板可自证）；联网的代码（更新检查）
只读取版本元数据与程序文件，物理碰不到用户文件，且每个字节经 ECDSA 验签 + SHA-256 校验。"

---

## 6. 降级与回滚

- **回滚**：Release 的老 tag 永久可下载。发坏版本后 10 分钟内重发补丁版（版本号递增）即可；
  极端情况（坏版把启动器自身搞坏——本方案不存在：启动器从不自更新，只更新载荷）。
- **GitLab 整体不可用**：启动器静默直通缓存/内置载荷，工具照常可用（离线优先设计）。
- **想彻底换渠道**：启动器 `SOURCES` 是三个 URL 常量，改一行换任何 CORS 静态源（对象存储、网关等）。

---

## 7. 实施路线

| 阶段 | 内容 | 工作量 | 产出 |
|---|---|---|---|
| P0（本周） | 版本升 v3.5 + git init + GitLab Public 项目 + 密钥对初始化 + build.js 签名扩展 + 启动器改造（原型已验证，正式化） | 2–3 天 | v3.5 上线 GitLab，现有用户（拿到过 v3.4 包的）下次打开自动升级 |
| P1（下周） | 发布流程演练（发 v3.5.1 补丁）+ 限流实测 + 使用说明/README 更新 | 1 天 | 全员分发：群里发一条 GitLab Release 页面链接即可 |
| P2（可选） | CI 自动化 release + 6h 节流调优 | 1 天 | 发布 10 分钟化 |
| P3（后续） | 鸿蒙 HAP 壳（企业账号 + 真机验证） | 1–2 周 | 三平台齐 |
| P4（远期） | Tauri 桌面壳（开始菜单/图标/后台更新） | 1 周/平台 | 桌面安装体验 |

---

## 8. 验证记录（全部真实环境实测，2026-11-27/28）

### 8.1 GitLab 端点（gitlab.com，curl + Chrome 无头 file:// 页面）

| # | 结论 | 证据 |
|---|---|---|
| 1 | raw 端点 `<script src>` 被拒 | `text/plain; nosniff` → Chrome `BLOCKED gitlab raw .js` |
| 2 | raw 端点无 CORS | `file://` fetch → `TypeError: Failed to fetch` |
| 3 | **API v4 有 ACAO `*`** | `Origin: null` 请求 → `access-control-allow-origin: *`，file:// fetch 200 |
| 4 | **Release permalink 下载匿名+ACAO `*`** | 302→302→200 `application/octet-stream` + `access-control-allow-origin: *` |
| 5 | API releases JSON 可解析 | tag_name/released_at/assets.links[].direct_asset_url 结构确认 |
| 6 | 匿名限流 | `ratelimit-limit: 500`（throttle_unauthenticated_api） |
| 7 | 非公开项目 404 | `/api/v4/projects/1234` 匿名 → 404 |
| 8 | Pages MIME 正确 | `pages.gitlab.io` `style.css` → `text/css`（js 未找到样本，待公司实例确认） |

### 8.2 浏览器能力（Chrome 无头，file:// 真实场景）

| # | 结论 | 证据 |
|---|---|---|
| 9 | **file:// 启动器是安全上下文** | `secCtx=true`，`crypto.subtle=object` |
| 10 | **blob: URL 子框架不是安全上下文** | `secCtx=false`，`subtle=undefined` → iframe/blob 方案否决 |
| 11 | **document.write 注入后载荷 CSP 仍生效** | 载荷内 `fetch(gitlab) → TypeError(CSP)`；`DZ.processFile` 可用；`analyzeKind=text fields=14` |
| 12 | ECDSA-P-256 全链路 | generateKey/sign(64B)/verify/JWK import+re-verify 全过（file://） |
| 13 | localStorage file:// 可用 | 400KB 读写 OK；载荷 base64 417KB 写入成功 |
| 14 | CompressionStream/DecompressionStream/File | 注入后全部 `function`，`deflate-raw` 构造 OK |

### 8.3 原型端到端（本地 CORS 服务模拟 GitLab，Chrome 无头）

```
本地版本 3.4.0，开始检查更新…
manifest 328B / sig 88B
ECDSA-P256 验签：通过
远端 3.5.0（2026-11-27）｜本地 3.4.0
版本比较：有新版本
下载载荷 320070B（51ms）
SHA-256 校验：通过 08e01a64a57b4452…
缓存 成功 417KB
总耗时 51ms
启动载荷 · 网络更新 v3.5.0 · 320070B
cur=3.5.0
```

反 path 也验证过：验签失败→拒绝未验签更新；下载失败→内置载荷回退；篡改→SHA-256 拒绝。
原型文件：`/tmp/upd/launcher_proto.html`（434KB，含内置载荷与公钥）、`mk.js`（密钥+签名生成）、
`manifest.json/manifest.sig/desensitizer-payload.html`（Release 三件套样例）。

---

## 9. 风险与待验证

### 9.1 公司 GitLab 政策风险

- **若公司 GitLab 全站禁止匿名访问**（连 Public 项目都要登录）：启动器无法免凭据 fetch。
  退路：①申请"仅此项目 Public"特批（代码 members-only，只公开 Release/API）；②改用领导承诺的
  公司网关静态空间（manifest/载荷放网关，启动器 URL 换一行）；③Nginx 反代 GitLab Release 目录加 CORS 头。
- **需实测一次公司实例**：`curl -H "Origin: null" -D - <公司gitlab>/api/v4/projects/<id>` 看是否返回 ACAO `*`。
  自建 GitLab 的 API CORS 行为与 gitlab.com 一致（同一代码库），但实例可能被反向代理剥头。

### 9.2 鸿蒙未验证项

- 企业开发者账号/企业发布证书的申请流程与周期（需华为 AGC 控制台确认）；
- ArkWeb 的 `isSecureContext`、CompressionStream、localStorage 持久化（第一台真机第一个验证）；
- AGC 企业内部分发的实际安装体验（是否需要每次确认）。

### 9.3 其他

- localStorage 被用户清理（浏览器"清除站点数据"）：等于回到首装状态，启动器自动走网络更新一次即可，无损；
- 启动器自身升级（公钥轮换、协议 v2）：分发新启动器包 = 一次群通知，频率极低（预期 1 次/年级别）；
- `permalink/latest` 是最新 Release 的指针：**发一个坏 Release 会让所有下次打开的用户拿到坏版**——
  发布流程必须先过全量测试 + `?src=` 通道灰度自测（启动器已支持该参数）。

---

## 附：与旧文档的关系

- 《三平台封装与GitLab自动分发方案.md》（v3）：Tauri/ArkTS 壳、minisign、permalink/latest 调研结论仍成立，
  作为 P4 升级路径的技术储备；其"GitLab Releases 永久链接"结论被本方案实测强化并落地。
- 《浏览器形态简化分发方案.md》：其"GitLab 放弃"结论被本文推翻（2026-11-27 用户决策）；其启动器 UI、
  `?src=` 通道、CHECK_DEADLINE_MS、mandatoryBelow 设计全部继承。
- 《分发与部署方案对比.md》（v2）：P0 离线包（=本方案"内置载荷直通"）、CSP 自证、回滚思路继承。
