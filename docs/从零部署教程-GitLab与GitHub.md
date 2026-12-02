# 从零部署教程（GitLab 托管 + GitHub 出 exe）

> 面向：你（项目负责人）首次部署。
> 预计耗时：GitLab 30~45 分钟，GitHub 15 分钟。
> 需要你准备的东西都列在下面，全部准备好再动手最省时间。

---

## 零、先搞清楚我们要建什么

```
                    ┌─────────────────────────────┐
                    │   你的 Mac（开发机）         │
                    │   改代码 → node src/build.js │
                    └──────────┬──────────────────┘
                               │ git push
              ┌────────────────┴────────────────┐
              ▼                                 ▼
   ┌─────────────────────┐          ┌──────────────────────┐
   │  公司 GitLab        │          │  GitHub              │
   │  （内网或私有）      │          │  （公开或私有）       │
   │                     │          │                      │
   │ ① 存源码            │          │ ① 存源码             │
   │ ② CI 跑测试         │          │ ② Actions 跑测试     │
   │ ③ CI 出 HTML 载荷   │          │ ③ Actions 打 exe     │
   │ ④ 签名 manifest     │          │ ④ 产出 artifact      │
   │ ⑤ 发布 Release      │          │                      │
   └──────────┬──────────┘          └──────────────────────┘
              │
              │ 匿名可访问的下载地址
              ▼
   ┌─────────────────────────────────────────┐
   │  同事的机器                              │
   │  ┌───────────┐  ┌───────────┐           │
   │  │ Windows   │  │  macOS    │  + 鸿蒙zip │
   │  │ .exe      │  │  .app     │           │
   │  └─────┬─────┘  └─────┬─────┘           │
   │        └──────┬───────┘                 │
   │               ▼                          │
   │    启动时自动检查更新                     │
   │    （验签 → 校验哈希 → 原子替换）         │
   └─────────────────────────────────────────┘
```

**两个平台分工**：

| 平台 | 干什么 | 为什么 |
|---|---|---|
| **公司 GitLab** | 源码仓库 + CI 测试 + 发布更新源 | 更新源必须**匿名可访问**（同事客户端要拉 manifest）；公司已经有，符合合规 |
| **GitHub** | 纯当"Windows 编译机" | macOS 无法交叉编译出 exe（实测过，硬限制）；GitHub 免费给 Windows runner |

GitHub 只是**借用编译能力**，更新源仍然指向公司 GitLab。同事完全感知不到 GitHub 的存在。

---

## 一、你需要准备的东西

### 1.1 必填（先把这些拿到手）

| 项 | 怎么获得 | 备注 |
|---|---|---|
| **GitLab 地址** | 你的公司 GitLab 域名，如 `https://gitlab.company.com` | 问 IT 或看浏览器地址栏 |
| **GitLab 账号** | 能创建项目的账号 | 通常就是你登录的那个 |
| **GitHub 账号** | https://github.com 注册 | 免费的即可 |

### 1.2 建议准备

| 项 | 用途 | 没有会怎样 |
|---|---|---|
| GitLab 项目 **ID（数字）** | 发布脚本要 | 可以用 URL 编码的项目路径替代，但数字更稳 |
| GitLab **Project Access Token** | CI 自动发 Release | 没有就只能手动上传 |
| GitLab **Windows Runner** | CI 直接出 exe | 没有就走 GitHub 出 exe |

> **项目 ID 在哪看**：创建项目后，项目首页右侧「项目信息」里有 `Project ID: 12345678`。

### 1.3 最关键的一件事：确认 GitLab 允许匿名下载

这是**整个自动更新链路的前提**。同事的客户端要能不带任何账号密码地拉取 manifest。

**验证方法**（项目建好后）：

```bash
# 换成你的地址和项目 ID
curl -I "https://你的gitlab/api/v4/projects/123/releases/permalink/latest/downloads"
```

看返回：
- ✅ 有 `access-control-allow-origin: *` 或返回 302/200 → **可以用**
- ❌ 返回 401/404 → **不能用**，说明项目是私有的，需要联系管理员

**如果公司 GitLab 强制私有**，有两条出路：

1. **让管理员开一个 Public 项目**专放更新文件（推荐，最简单）
2. **用内网网关转发**：在能匿名访问的内网 Nginx 上放 manifest 文件

这一步**必须先确认**，否则后面全白做。

---

## 二、GitLab 部署（分步操作）

### 第 1 步：创建项目

1. 登录公司 GitLab
2. 点右上角 `+` → **新建项目 / New project** → **创建空白项目 / Create blank project**
3. 填写：
   - **项目名称**：`desensitizer`（或 `脱敏工具`，随你）
   - **可见性**：优先选 **Public / 公开**
     （如果公司不允许公开，先建 Internal 内部可见，后面再想办法解决匿名下载）
   - **不要**勾选"用 README 初始化仓库"
4. 点「创建项目」

创建完记下 **Project ID**（项目首页右侧）。

### 第 2 步：把本地代码推到 GitLab

在**你的 Mac** 上打开终端：

```bash
# 进项目目录
cd /Users/passions/projects/zth/desensitizer

# 初始化 git 仓库（当前还不是 git 仓库）
git init

# 确认 .gitignore 会排除敏感文件（重要！）
cat .gitignore
# 应该能看到 .keys/ 和 .tools/ 被排除

# 关联远程仓库（把 URL 换成你的）
git remote add origin https://你的gitlab/你的用户名/desensitizer.git

# 首次提交
git add .
git commit -m "初始提交：脱敏工具 v4.0"

# 推送
git push -u origin main
```

> 如果分支名是 `master` 不是 `main`，把上面的 `main` 换掉。

**推送前务必确认这两个目录没被提交**：

```bash
git status --short | grep -E "\.keys|\.tools" || echo "✅ 敏感目录未纳入版本控制"
```

如果出现了，说明 `.gitignore` 有问题，先修正再推。

### 第 3 步：配置 CI 变量（放私钥）

1. 进项目 → **设置 / Settings** → **CI/CD** → 展开 **变量 / Variables**
2. 点「添加变量 / Add variable」，填：

| 字段 | 值 |
|---|---|
| **Key** | `MANIFEST_SIGNING_KEY` |
| **Value** | 你本地 `.keys/private.jwk` 的**完整内容** |
| **类型 / Type** | Variable |
| **勾选 Masked** | ✅ 是（避免日志泄露） |
| **勾选 Protected** | ✅ 是（只有 protected 分支/tag 能用） |

**怎么拿到私钥内容**：

```bash
cat /Users/passions/projects/zth/desensitizer/.keys/private.jwk
```

把输出的整个 JSON（含 `{"kty":"EC",...}`）复制粘贴进去。

> ⚠️ **这个私钥绝对不要发给任何人、不要提交到仓库。**
> 它一旦泄露，别人就能伪造更新包。丢了也没法补救（只能重新生成密钥对并让所有人重装）。

可以再加一个（可选，用于自动发 Release）：

| Key | Value |
|---|---|
| `GITLAB_TOKEN` | 你的 Project Access Token（Settings → Access Tokens 创建，勾 `api` 权限） |

### 第 4 步：跑第一次 CI（只测试，不发版）

推送代码后 CI 会自动跑 `test` 和 `build-web` 两个阶段（因为没有打 tag，不会触发原生构建和发布）。

去项目 → **构建 / Build** → **流水线 / Pipelines** 看结果：

- ✅ `test` 绿了 → 说明 510 项测试全过，环境没问题
- ✅ `build-web` 绿了 → HTML 载荷构建成功
- 如果红了，点进去看日志，通常是 Node 版本或路径问题

### 第 5 步：打 tag 触发完整发布

测试通过后，发第一个版本：

```bash
cd /Users/passions/projects/zth/desensitizer

git tag v4.0.0
git push origin v4.0.0
```

这会触发完整流水线：

```
test → build-web → [build-macos / build-windows] → sign → release
```

**注意**：如果你公司没有 macOS / Windows runner，`build-native` 这两个 job 会**卡住或跳过**。这没关系——Web 载荷、签名、Release 照样能成。

**没有 runner 怎么办**：
- Windows exe → 走 GitHub（见第三节）
- macOS .app → 你在本机 `cargo tauri build` 后手动上传到 Release

### 第 6 步：确认发布成功

去项目 → **部署 / Deploy** → **发布 / Releases**，应该能看到 `v4.0.0`。

再验证下载地址能匿名访问：

```bash
curl -I "https://你的gitlab/api/v4/projects/你的项目ID/releases/permalink/latest/downloads"
```

返回 302 或 200 就成功了。

### 第 7 步：把更新源填进客户端

这是**最后一步**，也是让自动更新真正生效的一步。

编辑 `src/双击启动.html`（约第 81 行），把地址填进去：

```javascript
var UPDATE_SOURCES = [
  'https://你的gitlab/api/v4/projects/你的项目ID/releases/permalink/latest/downloads/manifest.js'
];
```

**桌面版（Tauri）的更新源**在 Rust 侧，需要配置 base URL。查看：

```bash
grep -n "UPDATE_BASE\|base_url\|manifest.json" shell/src-tauri/src/update.rs | head
```

改完后重新构建：

```bash
node src/build.js --all
node shell/sync-payload.js
```

然后重新打包分发。

---

## 三、GitHub 出 exe（15 分钟）

> GitHub 在这里**只当编译机**。更新源仍指向公司 GitLab。

### 第 1 步：准备代码

`.github/workflows/build-windows.yml` 我已经写好了，直接在项目里。

**但推送前有件事要先处理**：`payload.html` 在 `.gitignore` 里（它是构建产物），而 Rust 编译时用 `include_str!` 读它。我在 workflow 里已经加了「先构建再同步」的步骤，所以 CI 不会失败，**你不需要改 .gitignore**。

### 第 2 步：创建 GitHub 仓库

1. 登录 https://github.com
2. 右上角 `+` → **New repository**
3. 填：
   - **Repository name**：`desensitizer`
   - **可见性**：建议 **Private**（工具虽不含敏感数据，但没必要公开）
   - **不要**初始化 README
4. 创建

### 第 3 步：推到 GitHub

```bash
cd /Users/passions/projects/zth/desensitizer

# 加第二个远程仓库（GitLab 那个保留）
git remote add github https://github.com/你的用户名/desensitizer.git

# 推送
git push github main
```

### 第 4 步：触发构建

1. 进 GitHub 仓库 → **Actions** 标签
2. 左侧选 **构建 Windows 安装包**
3. 右侧点 **Run workflow** → 再点绿色 **Run workflow**
4. 等约 10~15 分钟（首次要编译所有依赖，之后有缓存会快很多）

**看进度**：点进去能看到每个步骤。关键节点：

```
✓ 运行测试          ← 510 项测试
✓ 安装 Rust
✓ 安装 Tauri CLI
✓ 构建 HTML 载荷
✓ 同步载荷进 Tauri 壳
✓ 构建 exe          ← 最慢，5~10 分钟
✓ 上传 artifact
✓ 构建完成 ✅
```

### 第 5 步：下载 exe

构建完成后：
1. 点进那次运行
2. 页面**最下方** → **Artifacts** → 点 `脱敏工具-windows-exe` 下载
3. 解压得到 `.exe`，约 1.6~2 MB

**同时能在「构建摘要」里看到 SHA-256**，记下来，将来发版要用。

### 第 6 步（可选）：推 tag 自动发 GitHub Release

如果你想让 GitHub 也存档一份 exe：

```bash
git tag v4.0.0
git push github v4.0.0
```

会自动创建 Release 并附上 exe。

---

## 四、把 exe 放进 GitLab Release（形成闭环）

GitHub 打出的 exe 要让同事下载，应该放到 GitLab（统一入口）。

### 方式 A：手动上传（简单）

1. GitLab 项目 → **部署** → **发布** → 找到 `v4.0.0`
2. 点「编辑发布说明 / Edit release」
3. 在附件区上传 exe（和 .app）
4. 保存

### 方式 B：脚本上传（推荐，可重复）

把 exe 放到 `dist/` 下，然后：

```bash
cd /Users/passions/projects/zth/desensitizer

GITLAB_HOST="https://你的gitlab" \
GITLAB_PROJECT_ID="你的项目ID" \
GITLAB_TOKEN="你的token" \
node src/tools/publish-release.js
```

脚本会自动：
- 上传载荷到 Generic Package
- 创建/更新 Release
- 挂上桌面安装包

---

## 五、验证整条链路（部署完必做）

### 5.1 验证下载地址

```bash
# manifest 能匿名下载吗
curl -sI "https://你的gitlab/api/v4/projects/你的项目ID/releases/permalink/latest/downloads/manifest.json" | head -5

# 应该有 access-control-allow-origin: * 
```

### 5.2 验证签名

```bash
cd /Users/passions/projects/zth/desensitizer
# 本地重新验一遍签名，确保 CI 签的和公钥匹配
```

### 5.3 真机测试（最重要）

**必须在一台干净的电脑上测**，不能只在你开发机上：

1. 下载 exe → 安装
2. 打开 → 看标题版本号对不对
3. 拖个测试文件进去 → 能正常脱敏
4. 关掉 → 改个版本号发新版 → 重开 → 看是否提示更新

---

## 六、日常迭代流程（部署好之后）

```bash
# 1. 改代码
# 2. 改版本号
vim src/version.json          # 4.0.0 → 4.1.0
# 顺便改 src/index.html 的 <title> 和 <span class="ver">

# 3. 本地测试
cd src && node test/run.js && node test/restore.js && node test/ui-probe.js

# 4. 提交 + 打 tag + 推送
cd ..
git add . && git commit -m "v4.1：xxx 功能"
git tag v4.1.0
git push origin main --tags
git push github main --tags    # GitHub 同时打新 exe

# 5. CI 自动完成：测试 → 构建 → 签名 → 发布
# 6. 同事打开客户端 → 自动收到更新
```

**关键**：版本号是唯一触发更新的依据，**每次发版必须升版本号**，否则客户端认为已是最新。

---

## 七、常见问题

### Q1: GitLab 项目只能是私有的，匿名下载不了怎么办？

这是最常见的卡点。三个方案：

**方案 A（推荐）**：找管理员开一个 **Public 项目**，只放更新文件（manifest.json/sig/载荷），源码仍放私有项目。

**方案 B**：内网 Nginx 转发。让运维在能匿名访问的内网地址上把 manifest 文件放上去：

```nginx
location /desensitizer/ {
    alias /var/www/desensitizer/;
    add_header Access-Control-Allow-Origin *;
}
```

然后把 `UPDATE_SOURCES` 指向这个地址。

**方案 C**：如果公司有内部文件服务器/对象存储（MinIO 等），把 manifest 放上去，同样要求支持 CORS。

### Q2: CI 报错 "resources/payload.html 不存在"

漏了 `node shell/sync-payload.js`。我已在 `.gitlab-ci.yml` 的 `before_script` 里加了这一步，正常不会遇到。

### Q3: CI 报错 "MANIFEST_SIGNING_KEY 解析失败"

变量值格式不对。必须是**完整 JSON**，从 `{` 到 `}` 全都要，不能有换行或多余空格：

```json
{"kty":"EC","crv":"P-256","d":"...","x":"...","y":"..."}
```

### Q4: 客户端报"签名校验失败"

**几乎肯定是公钥不匹配**。因为 `signature.rs` 里的公钥是编译期烧入的。

解决：
```bash
# 用正确的私钥重新同步公钥
MANIFEST_SIGNING_KEY='你的私钥JSON' node src/tools/keys.js sync
# 然后重新编译客户端
```

这也是为什么 CI 里我把 `keys.js sync` 放在**编译之前**——就是要避免这个问题。

### Q5: Windows runner 要钱吗？

GitLab 自建 runner 免费（要自己准备机器）。GitLab SaaS 的 Windows runner 需付费。

**所以推荐用 GitHub 出 exe**——完全免费。

### Q6: 鸿蒙怎么办？

鸿蒙目前走 zip 分发包（`dist/分发包/脱敏工具v4.0.zip`）。已将版本号与三平台同步。鸿蒙原生包需要 Tauri 的鸿蒙支持，目前还不成熟，保持 zip 即可。

### Q7: 同事装的时候被杀毒软件拦了

正常，exe 没有代码签名证书（公司代码签名证书要花钱/审批）。内部自用可让大家加白名单。

---

## 八、检查清单（照这个核）

部署完成后逐项打勾：

### GitLab 侧
- [ ] 项目已创建，代码已推送
- [ ] `.keys/` 和 `.tools/` **没有**被提交（`git ls-files | grep keys` 应为空）
- [ ] CI 变量 `MANIFEST_SIGNING_KEY` 已配置（Masked + Protected）
- [ ] 首次 CI 跑通（test + build-web 绿）
- [ ] 打 tag 后 Release 创建成功
- [ ] **匿名访问验证**：`curl -I` 拿到 manifest 返回 200/302 且带 `access-control-allow-origin`
- [ ] 更新源地址已填进 `src/双击启动.html`

### GitHub 侧
- [ ] 仓库已创建，代码已推送
- [ ] Actions 页面能看到「构建 Windows 安装包」
- [ ] 手动触发构建成功
- [ ] 下载到 exe artifact
- [ ] SHA-256 已记录

### 客户端侧
- [ ] exe 在干净 Windows 机器上能装能跑
- [ ] .app 在本机能跑
- [ ] 标题版本号正确
- [ ] 卸载程序正常（设置 → 应用里能看到）
- [ ] 自动更新：改版本号发新版 → 老客户端能收到提示

---

## 九、现在就可以做的事

不用等你准备好全部信息，这些**现在就能做**：

### 我可以立刻帮你做的：
1. ✅ 已修好 CI 的公钥同步缺陷（`keys.js sync`）
2. ✅ 已写好 GitHub Actions workflow
3. ✅ 已验证干净环境能完整构建（哈希可复现）
4. ✅ 可以帮你生成 `manifest.js`（浏览器启动器用）

### 需要你提供信息后我才能做的：
1. ⏳ 把更新源地址填进代码（需要你的 GitLab 地址 + 项目 ID）
2. ⏳ 帮你把代码推到 GitLab（需要仓库地址，或你自己推）
3. ⏳ 帮你触发 GitHub 构建（需要仓库地址，或你自己点）

---

## 十、你告诉我这些，我就能往下推

最少只需要 **2 个信息**：

```
1. 公司 GitLab 地址：https://________________
2. 你的 GitHub 用户名：________________
```

如果还有，更好：
- GitLab 项目 ID（数字）
- GitLab 项目是 Public 还是 Private
- 是否有 Windows/Mac runner

**但即使只给上面两个，我也能帮你把本地配置全部改好、把该生成的文件生成出来**，你只需要执行 `git push` 和点一下 GitHub 的按钮。
