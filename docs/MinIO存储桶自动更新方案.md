# 脱敏工具 · 基于 MinIO 存储桶的自动更新方案

> 2026-12-03 · 取代此前「GitLab 托管」与「自建 nginx」两套方案。
> 结论先行：**现有验签/更新代码一行不用改，只需把 `UPDATE_SOURCES` 指向存储桶地址，再配好桶的匿名只读策略和 CORS。**

---

## 一、为什么是 MinIO，而不是 GitLab / 自建 nginx

| 维度 | GitLab（已放弃） | 自建 nginx（原计划） | MinIO 存储桶（本次） |
|---|---|---|---|
| 匿名访问 | 必须账号密码，**死路** | 可以 | `mc anonymous set` 一条命令 |
| CORS `Access-Control-Allow-Origin: *` | raw 端点没有 | 自己加 header | 默认 `*`，支持桶级规则 |
| MIME 正确性 | raw 被 `nosniff + text/plain` 拦死 | 自己配 types | 按扩展名自动，`.json`/`.js`/`.sig` 均正确 |
| 发版操作 | CI + API + 限流 500/h | rsync/scp 进容器 | `mc cp` 三条命令，或 CI 直接推 |
| 版本回滚 | 可 | 手工留目录 | 版本化目录 + 对象版本控制 |
| 运维成本 | 依赖 GitLab 管理员 | 要一台容器 + 维护 | 公司已有，托管 |

MinIO 是**对象存储**，不是代码仓库——它只做「放静态文件 + 匿名 GET」，恰好是更新链路需要的全部。

---

## 二、更新链路现状（代码已就位，无需改）

```
                 ┌──────────────── 存储桶（匿名只读）─────────────────┐
                 │  manifest.json   manifest.sig   manifest.js          │
                 │  4.0.0/脱敏工具.html   4.0.0/脱敏工具v4.0.zip          │
                 │  4.0.0/Desensitizer_4.0.0_x64-setup.exe（可选）      │
                 └────────────────────┬──────────────────────────────┘
                                      │ HTTPS GET
          ┌───────────────────────────┼───────────────────────────┐
          ▼                           ▼                           ▼
   Tauri 桌面版（.app/.exe）    浏览器启动器（鸿蒙/无壳）      同事直接下载
   update.rs                   双击启动.html                 浏览器打开链接
   ①拉 manifest.json           ①<script src> 注入 manifest.js
   ②拉 manifest.sig            ②读 window.DESK_UPDATE_MANIFEST
   ③ECDSA P-256 验签           ③版本比较，有新版则提示
   ④拒降级（版本比较）          ④给下载链接 + SHA-256 供人工核对
   ⑤拉载荷 → SHA-256+size 校验  （启动器不自动替换载荷，只提示）
   ⑥原子写 payload.html（.tmp+rename）
```

**安全顺序（update.rs，不可打乱）**：先验签 → 再比版本 → 再校验哈希 → 最后原子写。签名公钥 ECDSA P-256 在 `signature.rs` 里**编译期烧入**，私钥在 `.keys/private.jwk`（离线，绝不进仓库）。

### 三条链路各自怎么拿到更新

| 链路 | 拉什么 | 怎么拉 | 受 CORS 约束？ |
|---|---|---|---|
| 桌面版 Rust | `manifest.json` + `manifest.sig` + 载荷 | `reqwest` 同步 GET | **否**（不是浏览器） |
| 浏览器启动器 | `manifest.js` | `<script src>` 注入 | **否**（script 标签不受 CORS，但受 MIME 检查） |
| 人工下载 | `.exe` / `.zip` | 浏览器直链 | 否 |

→ 所以 MinIO 侧的硬要求只有两条：**匿名 GET 可用** + **`.js` 返回正确 MIME**。CORS 是为了将来扩展（比如启动器改 fetch）而顺手配上的，不是当前链路的必要条件。

---

## 三、存储桶布局与对象清单

建议桶名 `desensitizer`（或公司命名规范允许的最短名），根目录结构：

```
desensitizer/
├── manifest.json          ← 更新清单（Tauri 用）
├── manifest.sig           ← ECDSA 签名（DER hex）
├── manifest.js            ← 清单的 JS 版（浏览器启动器用）
├── 4.0.0/                 ← 按版本分目录，便于回滚
│   ├── 脱敏工具.html         ← 载荷 572,954 B，sha256 f4a0a284…
│   ├── 脱敏工具v4.0.zip      ← 鸿蒙分发包 191,558 B
│   └── Desensitizer_4.0.0_x64-setup.exe  ← 可选，CI 产物
└── 4.0.1/                 ← 下个版本并列存放
```

**为什么不把载荷放根目录**：版本化目录允许 `manifest.json` 保留历史指向，回滚只需改 manifest 指回旧目录并重签，不用重新上传任何文件。

**缓存策略**：
- `manifest.json / .sig / .js`：上传时设 `Cache-Control: no-cache`，保证发版立即被感知
- `4.0.0/*` 版本目录：内容不可变，可设 `Cache-Control: immutable, max-age=31536000`

---

## 四、MinIO 侧配置（管理员操作）

### 4.1 匿名只读策略（必须）

```bash
mc alias set company https://<minio-host>:<port> <ACCESS_KEY> <SECRET_KEY>
mc anonymous set download company/desensitizer
```

**注意**：预设 `download` 模板**同时授予 `s3:GetObject` 和 `s3:ListBucket`**，即任何人访问桶根 URL 会看到完整文件列表（XML）。对脱敏工具而言这不算泄密（都是公开分发的安装包），但如果公司规范不允许目录列举，用自定义策略去掉 ListBucket：

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {"AWS": ["*"]},
    "Action": ["s3:GetObject"],
    "Resource": ["arn:aws:s3:::desensitizer/*"]
  }]
}
```
```bash
mc anonymous set-json public-read-no-list.json company/desensitizer
```

### 4.2 桶级 CORS（建议）

MinIO AIStor 默认 `MINIO_API_CORS_ALLOW_ORIGIN=*`，且通配时会回显请求 Origin 并带 `Access-Control-Allow-Credentials: true`（由 `MINIO_API_CORS_ALLOW_CREDENTIALS_WITH_WILDCARD` 控制）。**这个默认行为对 `file://` 启动器（Origin 为 `null`）是友好的**，但更稳的做法是桶级显式规则：

`cors.xml`：
```xml
<CORSConfiguration>
  <CORSRule>
    <AllowedOrigin>*</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
    <MaxAgeSeconds>300</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>
```
```bash
mc cors set company/desensitizer cors.xml
```

### 4.3 验证清单（管理员配完跑一遍）

```bash
BASE=https://<minio-host>/desensitizer

# ① 匿名 GET 可用，且不暴露列表
curl -sI "$BASE/manifest.json" | grep -iE "HTTP/|content-type|access-control"
# 期望：HTTP 200，Content-Type: application/json，有 Access-Control-Allow-Origin: *

# ② .js 的 MIME 必须是 javascript，否则 <script src> 被浏览器拒
curl -sI "$BASE/manifest.js" | grep -i content-type
# 期望：application/javascript 或 text/javascript；绝不能是 text/plain

# ③ 根目录不能列出文件（若用了自定义策略）
curl -s -o /dev/null -w "%{http_code}\n" "$BASE/"
# 期望：403

# ④ 签名文件是二进制/文本均可，关键是不被 nosniff 拦
curl -sI "$BASE/manifest.sig" | grep -iE "content-type|x-content-type"
```

**已知坑（GitLab 时代的死因，MinIO 上要确认不复发）**：
- `.js` 返回 `text/plain` + `X-Content-Type-Options: nosniff` → `<script src>` 被浏览器静默拒绝。MinIO 按扩展名给 MIME，正常不会，但**必须用上面 ② 实测**。
- 证书：若 MinIO 用公司内部 CA，桌面版要 `--features company-ca` 编译（reqwest 默认 `webpki-roots` 不读系统证书库）；若用公网证书（Let's Encrypt 等）则无需。

---

## 五、代码侧改动（两处，各一行）

### 5.1 桌面版 `shell/src-tauri/src/update.rs`

```rust
const UPDATE_SOURCES: &[&str] = &[
    "https://<minio-host>/desensitizer",
];
```
`try_update()` 会拼成 `{base}/manifest.json`、`{base}/manifest.sig`、`{base}/{payload.file}`，与第三节的目录布局完全吻合。

### 5.2 浏览器启动器 `src/双击启动.html`

```js
var UPDATE_SOURCES = [
  'https://<minio-host>/desensitizer/manifest.js'
];
```
启动器用 `<script src>` 并行注入所有源，先返回者生效，总超时 2.5 秒后直通（`CHECK_DEADLINE_MS`）。

### 5.3 重新打包发布

改完两处后需重新打 .app / .exe / zip —— 因为 `UPDATE_SOURCES` 是**编译期/打包期固定**的，旧版安装包不知道新地址。**这是唯一一次需要人工分发的版本**；此后更新全部走自动链路。

---

## 六、日常发版流程

改完代码后先本机验证，再上传到桶。上传顺序：**先传版本目录 → 再传 manifest.sig → 最后传 manifest.json / manifest.js**。顺序反了会出现「manifest 指向的文件还不存在」的窗口期，桌面版会报「校验失败」。

```bash
# 1. 本机验证（必须先于一切）
node src/build.js                       # → dist/脱敏工具v4.0.html，双击复核
node shell/sync-payload.js
cargo tauri build --bundles app         # → .app（约 40 秒）

# 2. 用户认可后推 tag，CI 打 Windows exe（12–16 分钟）

# 3. 出包后重签清单
node src/build.js --all && node src/tools/sign-manifest.js

# 4. 上传到桶（先版本目录，后清单）
mc cp dist/releases/versions/4.0.1/     company/desensitizer/4.0.1/ --recursive
mc cp --attr "Cache-Control=no-cache" dist/releases/manifest.sig  company/desensitizer/
mc cp --attr "Cache-Control=no-cache" dist/releases/manifest.json company/desensitizer/
mc cp --attr "Cache-Control=no-cache" dist/releases/manifest.js   company/desensitizer/
```

回滚：把 `manifest.json` 指回旧版本目录并重签，再传一次即可，**不删版本目录**。

## 七、安全模型

| 威胁 | 防护 | 位置 |
|---|---|---|
| 存储桶被篡改（恶意 manifest/载荷） | ECDSA P-256 签名，公钥编译期烧入，**私钥离线** | update.rs / signature.rs |
| 中间人替换载荷 | HTTPS + 签名覆盖 payload.sha256 + 下载后 SHA-256 比对 | update.rs |
| 降级攻击（推旧版含漏洞） | 拒降级：manifest.version ≤ 当前版本直接拒 | update.rs |
| 传输损坏 | SHA-256 + size 双校验 | update.rs |
| 写一半断电/崩溃 | 原子写 `.tmp` + rename | update.rs |
| 用户文件外泄 | 载荷 CSP `connect-src 'none'`，文件不出浏览器 | index.html |
| 桶内文件被匿名改写 | 匿名策略只有 GetObject，无 PutObject | 桶策略 |
| 目录列举泄露发布历史 | 自定义策略去掉 ListBucket（可选） | 桶策略 |

**信任链的根是私钥**：拿到 `.keys/private.jwk` 就能签任意 payload。私钥应离线保存，CI 通过 `MANIFEST_SIGNING_KEY` secret 注入。

## 八、与现有工具链的衔接

| 环节 | 现状 | MinIO 时代 |
|---|---|---|
| 构建 / 签名 | `build.js --all` + `sign-manifest.js` | 不变 |
| Windows exe | GitHub CI（tag 触发） | 不变，产物下载后 `mc cp` 进桶 |
| macOS .app | 本机 `cargo tauri build` | 不变，zip 后 `mc cp` 进桶 |
| 鸿蒙 zip | `build.js --pkg` | 不变 |
| 上传 | `publish-release.js`（GitLab API，已失效） | **改为 `mc cp`** |
| 更新源 | `UPDATE_SOURCES` 空 | 填 MinIO 地址 |

`publish-release.js` 的替代方案：

| 方案 | 做法 | 评价 |
|---|---|---|
| A | `child_process` 调 `mc cp` | 需发布机装 mc，代码简单 |
| B | AWS SDK | 引入依赖，与「零依赖」原则冲突 |
| C | 手写 SigV4 + fetch | 零依赖但实现易错 |
| D | 手工 `mc cp` 三条命令 | **推荐起步**：周级发版，运维成本远低于维护上传代码 |

## 九、待你确认

1. **MinIO 地址与桶名**（如 `https://minio.company.com/desensitizer`）
2. **证书**：公网 CA 还是公司内部 CA？内部 CA 需 `--features company-ca` 重新编译
3. **mc 权限**：你能否执行 `mc anonymous set` / `mc cp`？若不能需管理员代配 4.1/4.2
4. **匿名只读是否被安全规范接受**：若必须鉴权，`file://` 启动器无法安全存 token，链路会断——**强烈建议争取匿名只读**

---

## 附：本次调研参考

- [mc anonymous set](https://docs.min.io/aistor/reference/cli/mc-anonymous/mc-anonymous-set/) — 匿名策略命令
- [CORS Configuration](https://docs.min.io/aistor/administration/cors-configuration/) — 全局/桶级 CORS 与通配凭据行为
- [mc anonymous get](https://docs.min.io/aistor/reference/cli/mc-anonymous/mc-anonymous-get/) — 查看当前策略
- [预设 download 模板含 ListBucket 的说明](https://www.volcengine.com/article/4174940) — 为何建议自定义策略去列表
