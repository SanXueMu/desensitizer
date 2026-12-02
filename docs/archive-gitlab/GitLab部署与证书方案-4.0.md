# GitLab 部署与证书方案（4.0）

> 给管理员的核心清单在**第七章**，可直接转发。

---

## 一、总体流程

```
开发者本地
  │ 1. 改代码 → node src/build.js --all
  │ 2. node src/tools/sign-manifest.js（私钥签名）
  │ 3. git push --tags
  ▼
GitLab CI
  │ 4. 测试（8 个套件）
  │ 5. 构建载荷 + 三平台原生包
  │ 6. 上传 Generic Package + 创建 Release
  ▼
用户端
  │ 7. 首次：下载安装包（exe/app/zip）
  │ 8. 后续：启动时后台查 manifest → 验签 → 下载载荷 → 下次启动生效
```

---

## 二、仓库准备（管理员操作）

### 2.1 项目可见性

| 可见性 | 匿名下载 | 适用场景 |
|---|---|---|
| **Public** | ✅ 可直接下载 Release / Package | 全公司分发（**推荐**） |
| Internal | ⚠️ 需登录 GitLab | 仅公司内网用户 |
| Private | ❌ 必须 token | 不推荐用于分发 |

> **关键**：`releases/permalink/latest/downloads` 在 Public 项目下**匿名可用**（已实测，返回 302 到 Generic Package，带 `access-control-allow-origin: *`）。

### 2.2 需要开启的功能

- **Package Registry**：Settings → General → Visibility → Packages（设为 Everyone With Access 或 Public）
- **Releases**：默认开启

### 2.3 建议的目录约定

```
项目根/
├── manifest.json        ← 客户端拉取的入口
├── manifest.sig         ← 签名
└── versions/
    └── 4.0.0/
        ├── 脱敏工具.html      ← 载荷（三平台共用）
        └── 脱敏工具v4.0.zip   ← 鸿蒙包
```

这些文件**不提交到 git**，由 CI 上传到 Generic Package。

---

## 三、证书问题（最关键的坑）

### 3.1 三种情况

#### 情况 A：公有 CA 证书（Let's Encrypt / DigiCert / 阿里云等）

**现状**：Tauri 的 `reqwest` 默认使用**系统根证书库**（Windows CryptoAPI / macOS Keychain），公有 CA 自动信任。

**动作**：无需任何额外配置，直接可用。

**验证方法**（在目标机上）：
```bash
curl -I https://gitlab.公司域名.com
# 若返回 200/302 且无证书错误 → 公有 CA 且已信任
```

#### 情况 B：公司内部 CA 证书 ⚠️ 最常见

**现象**：浏览器能访问（因为 IT 把根证书装进了系统信任库），但客户端可能报：
```
error: certificate verify failed: unable to get local issuer certificate
```

**原因**：Tauri 用的 `rustls` + `webpki-roots`（内置 Mozilla 根证书），**不读系统证书库**，不认识公司内部 CA。

**解决方案（按推荐度）**：

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **B1（推荐）** | 用 `rustls-native-certs`，读系统证书库 | 与浏览器行为一致，无需分发证书 | 依赖目标机已装根证书 |
| **B2** | 把公司 CA 根证书**编译期烧进二进制** | 完全不依赖系统 | 证书轮换需重新发版 |
| B3 | 让管理员给公共 CA 证书 | 最省事 | 需要 IT 配合换证书 |

**B2 的具体做法**（本方案已预留）：
```rust
// update.rs 里改用
let cert = reqwest::Certificate::from_pem(include_bytes!("../certs/company-ca.crt"))?;
let client = reqwest::blocking::Client::builder()
    .add_root_certificate(cert)     // ← 加上这一行
    .build()?;
```

**需要管理员提供**：
- 公司 CA 根证书文件（`.crt` 或 `.pem`，DER 也可）
- 或者告诉我证书的签发机构，我去找公开的根证书

#### 情况 C：自签名证书（无 CA）

**不推荐**。若必须用，只能烧进二进制做 pinning：
```rust
.add_root_certificate(reqwest::Certificate::from_pem(include_bytes!("../certs/self-signed.crt"))?)
```

> **绝不做**：`danger_accept_invalid_certs(true)` —— 这等于关闭证书校验，中间人可任意替换载荷，直接破坏"来源可验证"这个安全目标。

### 3.2 需要向管理员确认的具体问题

见第七章清单。

---

## 四、认证问题

### 4.1 情况 A：Public 项目（推荐，零认证）

客户端直接拉：
```
GET https://gitlab.公司.com/api/v4/projects/<id>/releases/permalink/latest/downloads/manifest.json
```

无需任何 token。**这是最优解。**

> **实测结论**（来自 v3.5 验证）：
> - `releases/permalink/latest/downloads` 匿名可用 ✅
> - 返回 302 跳转到 Generic Package，带 `access-control-allow-origin: *` ✅
> - 仓库 raw 端点**不可用**：返回 `x-content-type-options: nosniff`，`<script src>` 被浏览器拦，且无 CORS ❌

### 4.2 情况 B：Private 项目（需认证）

三种选择：

| 方案 | 安全性 | 说明 |
|---|---|---|
| **B1：CI 把文件推到内网静态服务器** | ✅ 高 | 客户端访问 Nginx，不碰 GitLab 认证 |
| **B2：Project Access Token（只读 + read_api）** | ⚠️ 中 | token 烧进二进制可被逆向提取，只适合低敏感 |
| B3：客户端内置 GitLab 账号 | ❌ 低 | 账号泄露风险大 |

**推荐 B1**：让管理员给一个内网静态目录（Nginx/Apache），CI 发布时 rsync 过去。这样：
- 不依赖 GitLab 认证
- 可以用内网 CA 或 HTTP（内网隔离下可接受）
- 更新速度更快（不经过 GitLab API 限流）

### 4.3 限流注意

GitLab API 未认证限流 **500 次/小时/IP**（实测）。如果全公司几百人同时启动检查更新，会打满。

**对策**：
- 更新检查加**随机延迟**（启动后 0-30 秒随机）
- 检查失败**静默降级**（用本地版本，不打扰用户）
- 检查间隔≥24 小时（记录上次检查时间）

---

## 五、CI 变量配置

在 GitLab 项目 → Settings → CI/CD → Variables 添加：

| 变量名 | 值 | 保护 | 掩码 |
|---|---|---|---|
| `MANIFEST_SIGNING_KEY` | ECDSA P-256 私钥 JWK（JSON 单行） | ✅ Protected | ✅ Masked |
| `GITLAB_TOKEN` | Project Access Token（`api` 权限） | ✅ | ✅ |
| `GITLAB_PROJECT_ID` | 项目数字 ID | — | — |
| `GITLAB_HOST` | `https://gitlab.公司.com` | — | — |
| `COMPANY_CA_CERT` | （可选）公司 CA 证书 PEM 内容 | ✅ | — |

---

## 六、Runner 要求

| 任务 | Runner 要求 |
|---|---|
| test / build-web / sign / release | Linux + Docker（`node:20` 镜像即可） |
| build-macos | **需要 macOS runner**（GitLab SaaS 提供，自建需自己挂 Mac） |
| build-windows | **需要 Windows runner**（PowerShell） |

**若没有 macOS/Windows runner**：
- macOS 包可在开发者的 Mac 上手动构建后上传（本方案已支持本地 `cargo tauri build`）
- Windows 包必须找一台 Windows 机器构建（或用 GitHub Actions 免费 Windows runner）

---

## 七、给管理员的清单（可直接转发）

> 你好，我们有一个内部工具需要放到 GitLab 上分发，想确认以下几点：
>
> **1. 项目可见性**
> 能否建一个 **Public**（或对全公司可见）的项目？
> 客户端需要匿名读取 Release 附件才能自动更新。
>
> **2. 证书类型**
> 我们的 GitLab 用的是**公有 CA 证书**（如 Let's Encrypt/DigiCert）还是**公司内部 CA**？
> - 如果是内部 CA，能否提供**根证书文件**（`.crt`/`.pem`）？我们需要编译进客户端程序，否则 HTTPS 校验会失败。
>
> **3. Release 与 Package Registry**
> 能否开启 Package Registry，并允许匿名下载？
> 我们计划用：
> `https://gitlab.公司域名/api/v4/projects/<项目ID>/releases/permalink/latest/downloads`
>
> **4. 上传大小限制**
> 单个文件约 500KB（HTML 载荷），安装包 4-10MB。
>
> **5. Runner**
> - 是否有 Linux runner（跑测试和构建）？
> - 是否有 **Windows runner**（打 .exe 包）？
> - 是否有 **macOS runner**（打 .app/.dmg 包）？如果没有，我们本地构建。
>
> **6. 网络可达性**
> 员工电脑能否直接访问 `gitlab.公司域名`？是否有 IP 白名单或 VPN 要求？
>
> **7. 限流**
> 未认证 API 限流是 500 次/小时/IP。我们有几百名用户，会做随机延迟和 24 小时间隔来避免打满，但想确认这个限制。

---

## 八、鸿蒙分发（保持压缩包）

鸿蒙用户流程不变：

1. 下载 `脱敏工具v4.0.zip`
2. 解压到任意目录
3. 双击 `双击启动.html`
4. 首次运行会检查更新（走现有 HTML 链路，已实测通过）

**更新链路**（v3.5 已验证）：
```
双击启动.html
  → fetch manifest.json + manifest.sig（CORS: GitLab API 带 ACAO *）
  → WebCrypto 验签（ECDSA P-256，公钥内嵌在 HTML 里）
  → fetch 载荷（~500KB）
  → SHA-256 校验
  → localStorage 缓存（实测可写 400KB+）
  → document.write 注入载荷
  → 载荷自带 CSP connect-src 'none' 依然生效
```

**实测数据**：全链 51ms（本地服务器），载荷 320KB 时缓存 base64 后 417KB。

---

## 九、发版操作手册

```bash
# 1. 改版本号（唯一来源）
vim src/version.json      # 改 version: "4.1.0"

# 2. 构建 + 签名（本地验证）
node src/build.js --all
node src/tools/sign-manifest.js

# 3. 跑测试
cd src && node test/run.js && node test/update-chain.js && cd ..

# 4. 构建原生包（各平台分别做）
node shell/sync-payload.js
cd shell/src-tauri && cargo tauri build

# 5. 提交并打 tag
git add -A && git commit -m "release: v4.1.0"
git tag v4.1.0 && git push origin master --tags

# 6. CI 自动完成：测试 → 构建 → 签名 → 上传 Release
```

**版本号规则**：
- 唯一来源是 `src/version.json` 的 `version` 字段
- 格式必须 `x.y.z`
- 客户端只接受**更高版本**（拒绝降级）
