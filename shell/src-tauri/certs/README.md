# 证书目录

把公司内部 CA 根证书放到这里（`.crt` 或 `.pem`，PEM 格式）。

## 何时需要

- 公司 GitLab 用**内部 CA** 签发的证书（浏览器能访问，因为 IT 装了根证书）
- Tauri 的 reqwest 默认用 webpki-roots（Mozilla 内置根证书），不认识公司 CA

## 文件命名

```
certs/company-ca.crt      ← 公司根证书（必需，若用内部 CA）
```

## 如何获取

```bash
# 方法 1：从 GitLab 服务器取
openssl s_client -connect gitlab.公司域名.com:443 -showcerts </dev/null 2>/dev/null | \
  openssl x509 -outform PEM > company-ca.crt

# 方法 2：问 IT 要根证书文件

# 方法 3：从系统钥匙串导出（macOS）
security find-certificate -a -p /Library/Keychains/System.keychain > company-ca.crt
```

## 注意

- 这个文件会**编译进二进制**，不要放私钥
- 证书轮换后需要重新发版
- 如果 GitLab 用公有 CA（Let's Encrypt/DigiCert），**不需要**这个目录
