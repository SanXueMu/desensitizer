//! update.rs —— 自动更新（拉 manifest → 验签 → 校验哈希 → 写缓存）
//!
//! 更新不阻塞首屏：启动后开后台线程跑，成功则**下次启动**生效
//! （运行中替换 payload.html 会导致当前 WebView 读到半截文件）。
//!
//! 安全顺序（顺序不能颠倒）：
//!   1. 下载 manifest.json + manifest.sig
//!   2. **先验签**——验签不过就丢弃，连版本号都不看
//!   3. 验签通过后比较版本号（拒绝降级）
//!   4. 下载载荷
//!   5. 校验 SHA-256 + size
//!   6. 原子写入（先写 .tmp 再 rename），避免断电留下半个文件

use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Duration;

use crate::data_dir;
use crate::signature;

/// 更新源 —— 公司 MinIO 存储桶（桶 update / 前缀 pii/）
///
/// ★ 端口必须用 9000（S3 API）。9001 是 MinIO Console 管理后台，
///   对任何路径都返回 SPA 的 index.html（200 + text/html + nosniff），
///   填 9001 会把 HTML 当 JSON 解析失败，且 nosniff 会拦死启动器的 script 注入。
///   浏览器里看到的 https://192.168.8.6:9001/browser/update/pii/ 是管理页面，不是对象地址。
///
/// 结构：{base}/manifest.json + manifest.sig + {版本}/脱敏工具.html
/// 例：  https://192.168.8.6:9000/update/pii/manifest.json
///
/// 证书由公司内部 CA（CN=zthcpa-WIN-5R8ND0DRFD0-CA）签发，
/// 编译时必须加 `--features company-ca`，否则 reqwest 验 TLS 失败。
///
/// 为空数组 = 不检查更新（本地开发 / 未部署时的安全默认）
const UPDATE_SOURCES: &[&str] = &["https://192.168.8.6:9000/update/pii/desensitizer"];

const CHECK_TIMEOUT: Duration = Duration::from_secs(8);

pub fn log(msg: &str) {
    let p = data_dir().join("update.log");
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(p) {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "[{}] {}", ts, msg);
    }
}

/// 本地载荷版本号（存在 manifest.json 里的 version 字段）
/// 本地版本号 —— 判断"是否需要更新"的唯一依据。
///
/// ⚠️ 这里取**两个来源的较大者**，不能只读缓存清单：
///   ① 二进制内置版本（CARGO_PKG_VERSION）—— 用户实际装的那一版
///   ② 上次自动更新成功时写下的 manifest.json 里的版本
///
/// 为什么必须取大者：全新安装时 ②不存在，若只读 ②会得到 "0.0.0"，
/// 于是远端任意版本都 > 0.0.0，导致每次启动都重新下载一遍载荷（白耗流量）。
/// 反之若只读 ①，用户自动更新到 v4.0.1 后（未重装），本地版本仍显示 4.0.0，
/// 会反复下载同一个 4.0.1。
///
/// 与文件内容无关：载荷内容变了但 version 没涨，**不会**触发更新。
fn local_version() -> String {
    let embedded = env!("CARGO_PKG_VERSION");

    let cached = fs::read_to_string(data_dir().join("manifest.json"))
        .ok()
        .and_then(|raw| extract_json_string(&raw, "version"));

    match cached {
        Some(c) if cmp_version(&c, embedded) == std::cmp::Ordering::Greater => c,
        _ => embedded.to_string(),
    }
}

/// 极简 JSON 字段提取（避免为一个字段引入 serde 用于解析整份 manifest 的冗余；
/// 签名校验针对原始字节，解析只需拿 version / sha256 / size）
fn extract_json_string(json: &str, key: &str) -> Option<String> {
    let pat = format!("\"{}\"", key);
    let i = json.find(&pat)?;
    let rest = &json[i + pat.len()..];
    let colon = rest.find(':')?;
    let after = rest[colon + 1..].trim_start();
    if !after.starts_with('"') {
        return None;
    }
    let body = &after[1..];
    let end = body.find('"')?;
    Some(body[..end].to_string())
}

fn extract_json_number(json: &str, key: &str) -> Option<u64> {
    let pat = format!("\"{}\"", key);
    let i = json.find(&pat)?;
    let rest = &json[i + pat.len()..];
    let colon = rest.find(':')?;
    let after = rest[colon + 1..].trim_start();
    let end = after.find(|c: char| !c.is_ascii_digit())?;
    after[..end].parse().ok()
}

fn cmp_version(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<u64> = a.split('.').map(|x| x.parse().unwrap_or(0)).collect();
    let pb: Vec<u64> = b.split('.').map(|x| x.parse().unwrap_or(0)).collect();
    for i in 0..pa.len().max(pb.len()) {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        if x != y {
            return x.cmp(&y);
        }
    }
    std::cmp::Ordering::Equal
}

/// 公司内部 CA 根证书（编译期可选）。
///
/// 为什么需要：Tauri 的 reqwest 默认用 webpki-roots（Mozilla 内置根证书），
/// **不读系统证书库**。如果公司 GitLab 用内部 CA 签发的证书，浏览器能访问
/// （IT 装了根证书）但这里会报 certificate verify failed。
///
/// 解决办法：把根证书放到 certs/company-ca.crt，构建时会自动编译进二进制。
/// 若公司用公有 CA（Let's Encrypt / DigiCert），这个文件不存在，走默认路径即可。
///
/// 安全底线：绝不 accept_invalid_certs(true)——那等于允许中间人替换载荷。
#[cfg(feature = "company-ca")]
const COMPANY_CA_PEM: &[u8] = include_bytes!("../certs/company-ca.crt");

/// 进程内共享的 HTTP 客户端。
///
/// 一次更新要发 3 个请求（manifest / sig / 载荷），若每个都新建 client：
///   - 每次重新解析一遍公司根证书，日志里会重复出现「已加载公司内部 CA 根证书」
///   - 每次重新做 TLS 握手，三个请求之间无法复用连接
/// 缓存后只建一次，日志干净、连接复用。
static CLIENT: std::sync::OnceLock<Result<reqwest::blocking::Client, String>> =
    std::sync::OnceLock::new();

fn build_client() -> Result<reqwest::blocking::Client, String> {
    #[allow(unused_mut)]
    let mut b = reqwest::blocking::Client::builder().timeout(CHECK_TIMEOUT);

    #[cfg(feature = "company-ca")]
    {
        match reqwest::Certificate::from_pem(COMPANY_CA_PEM) {
            Ok(cert) => {
                b = b.add_root_certificate(cert);
                log("已加载公司内部 CA 根证书");
            }
            Err(e) => return Err(format!("公司 CA 证书解析失败：{}", e)),
        }
    }

    b.build().map_err(|e| format!("初始化 HTTP 客户端失败：{}", e))
}

/// 取共享客户端（首次调用时构建，之后复用）。
fn client() -> Result<&'static reqwest::blocking::Client, String> {
    CLIENT.get_or_init(build_client).as_ref().map_err(|e| e.clone())
}

fn http_get(url: &str) -> Result<Vec<u8>, String> {
    let client = client()?;
    let resp = client.get(url).send().map_err(|e| {
        // 展开完整错误链：{e} 只给顶层信息（如 "error sending request"），
        // 真正原因（DNS / 证书 / 连接被拒）在 source() 里。少了它，
        // 排障只能看到一句无信息量的话。
        let mut msg = format!("请求失败：{}", e);
        let mut src = std::error::Error::source(&e);
        let mut depth = 1;
        while let Some(s) = src {
            msg.push_str(&format!(" | 原因{}：{}", depth, s));
            src = s.source();
            depth += 1;
        }
        msg
    })?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let mut buf = Vec::new();
    resp.take(16 * 1024 * 1024)  // 上限 16MB，防内存炸
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取失败：{}", e))?;
    Ok(buf)
}

/// 检查并应用更新（后台线程调用）
pub fn check_and_apply() {
    if UPDATE_SOURCES.is_empty() {
        log("更新检查跳过：UPDATE_SOURCES 未配置");
        return;
    }

    for base in UPDATE_SOURCES {
        match try_update(base) {
            Ok(Some((from, to))) => {
                log(&format!("更新成功：{} → 新版本 {}（下次启动生效）", from, to));
                return;
            }
            Ok(None) => {
                log("已是最新版本");
                return;
            }
            Err(e) => {
                log(&format!("更新源 {} 失败：{}", base, e));
                // 换下一个源
            }
        }
    }
}

fn try_update(base: &str) -> Result<Option<(String, String)>, String> {
    let base = base.trim_end_matches('/');

    // ① 拉 manifest + 签名
    let manifest_bytes = http_get(&format!("{}/manifest.json", base))?;
    let sig_hex = String::from_utf8(http_get(&format!("{}/manifest.sig", base))?)
        .map_err(|_| "manifest.sig 不是文本".to_string())?;
    let sig_der = signature::hex_decode(&sig_hex).ok_or("manifest.sig 格式错误")?;

    // ② 先验签——不过就丢弃，不看版本号
    if !signature::verify(&manifest_bytes, &sig_der) {
        return Err("manifest 验签失败（可能被篡改）".into());
    }
    let manifest = String::from_utf8(manifest_bytes.clone()).map_err(|_| "manifest 不是 UTF-8")?;

    // ③ 版本比较（拒绝降级）
    let remote = extract_json_string(&manifest, "version").ok_or("manifest 缺 version")?;
    let local = local_version();
    if cmp_version(&remote, &local) != std::cmp::Ordering::Greater {
        return Ok(None);
    }

    // ④ 拉载荷
    let payload_file = extract_json_string(&manifest, "file")
        .ok_or("manifest 缺 payload.file")?;
    let expect_sha = extract_json_string(&manifest, "sha256").ok_or("manifest 缺 payload.sha256")?;
    let expect_size = extract_json_number(&manifest, "size").unwrap_or(0);

    let payload = http_get(&format!("{}/{}", base, payload_file.trim_start_matches('/')))?;

    // ⑤ 校验哈希与大小
    if expect_size > 0 && payload.len() as u64 != expect_size {
        return Err(format!("载荷大小不符：期望 {} 实际 {}", expect_size, payload.len()));
    }
    let actual_sha = sha256_hex(&payload);
    if !actual_sha.eq_ignore_ascii_case(&expect_sha) {
        return Err("载荷 SHA-256 不匹配（可能被替换）".into());
    }

    // ⑥ 原子写入
    let dir = data_dir();
    let tmp = dir.join("payload.html.tmp");
    fs::write(&tmp, &payload).map_err(|e| format!("写临时文件失败：{}", e))?;
    fs::rename(&tmp, dir.join("payload.html")).map_err(|e| format!("替换载荷失败：{}", e))?;
    fs::write(dir.join("manifest.json"), &manifest_bytes)
        .map_err(|e| format!("写 manifest 失败：{}", e))?;

    log(&format!("载荷已更新：{} 字节 sha256={}", payload.len(), actual_sha));

    // 把"更新前版本"一起带出去：此处 local 变量已不再受写缓存影响，
    // 若改成调用 local_version() 会读到刚写进磁盘的新版本，日志变成
    // 「4.0.1 → 4.0.1」这种误导排障的文案。
    Ok(Some((local, remote)))
}

/// SHA-256（自己算，避免多引一个 crate 版本冲突）
fn sha256_hex(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(data);
    let out = h.finalize();
    out.iter().map(|b| format!("{:02x}", b)).collect()
}

#[allow(dead_code)]
fn _unused(_: PathBuf) {}
