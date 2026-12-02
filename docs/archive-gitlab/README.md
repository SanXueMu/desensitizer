# GitLab 方案归档（已作废）

**2026-12-02 起，GitLab 不再作为分发渠道。**

原因：GitLab 管理员确认公司 GitLab 必须账号密码才能下载项目，无法匿名访问。
而自动更新要求客户端**不带凭据**就能拉取 manifest，这是硬前提，GitLab 无法满足。

## 现行方案

- **Windows exe 构建**：GitHub Actions（`.github/workflows/build-windows.yml`），推 tag 自动出包
- **分发与自动更新**：公司 nginx + 专属域名托管静态文件（待部署）

## 本目录文档的取舍

| 文档 | 保留价值 |
|---|---|
| GitLab部署与证书方案-4.0.md | **证书章节**仍有用（公司内网 CA → `--features company-ca`），GitLab 部分作废 |
| GitLab静态托管与自动更新方案.md | **更新协议**（manifest 格式、验签流程）仍有效，托管部分作废 |
| 三平台封装与GitLab自动分发方案.md | Tauri 壳设计思路仍有效，GitLab 部分作废 |
| 从零部署教程-GitLab与GitHub.md | **第三章 GitHub 出 exe** 仍有效，其余作废 |

阅读时请把所有 `gitlab.company.com/api/v4/...` 的地址替换为 nginx 域名。
