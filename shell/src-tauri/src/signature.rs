//! signature.rs —— manifest 验签（ECDSA P-256 + SHA-256）
//!
//! **公钥编译期烧进二进制**：前端拿不到、改不了，这是更新链路安全的基础。
//! 载荷只有在 manifest 验签通过、且 SHA-256 匹配时才会被采用。
//!
//! 威胁模型：
//!   - 攻击者篡改 GitLab 上的 manifest.json  → 验签失败，丢弃
//!   - 攻击者替换载荷文件                    → SHA-256 不匹配，丢弃
//!   - 攻击者回滚到旧版本                    → 版本比较拒绝降级
//!   - 中间人替换证书（若信了自签证书）      → 见 cert.rs 说明，绝不 accept_invalid_certs

use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
use p256::EncodedPoint;

/// 编译期内嵌的公钥（由 src/tools/keys.js 生成，勿手改）
/// x / y 是 P-256 仿射坐标的 base64url 编码（43 字符 = 32 字节）
const PUB_X_B64URL: &str = "Q_2m1bX6kZ_KzUeU9qTGLOSx7kiZ-s0ONetona2Mh80";
const PUB_Y_B64URL: &str = "7hjyb9R2zbzIm6yoWOgJnZGVJ-KTapneQSNqwD8FHD4";

/// base64url 解码（无填充）。自己实现，避免为了一个函数引整包 base64。
fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for c in s.bytes() {
        let v = match TABLE.iter().position(|&t| t == c) {
            Some(v) => v as u32,
            None => return None,
        };
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Some(out)
}

/// 构造内置验证键
fn verifying_key() -> Option<VerifyingKey> {
    let x = b64url_decode(PUB_X_B64URL)?;
    let y = b64url_decode(PUB_Y_B64URL)?;
    if x.len() != 32 || y.len() != 32 {
        return None;
    }
    // 未压缩点前缀 0x04 + X + Y
    let mut point = Vec::with_capacity(65);
    point.push(0x04);
    point.extend_from_slice(&x);
    point.extend_from_slice(&y);
    let ep = EncodedPoint::from_bytes(&point).ok()?;
    VerifyingKey::from_encoded_point(&ep).ok()
}

/// 验签：manifest 的**原始字节** + DER 签名
///
/// 注意：签名对象必须是 manifest.json 的原始字节，不能是解析后重新序列化的结果
/// （空格 / 键序 / 编码差异都会导致验签失败）。
pub fn verify(manifest_bytes: &[u8], sig_der: &[u8]) -> bool {
    let vk = match verifying_key() {
        Some(k) => k,
        None => return false,
    };
    let sig = match Signature::from_der(sig_der) {
        Ok(s) => s,
        Err(_) => return false,
    };
    vk.verify(manifest_bytes, &sig).is_ok()
}

/// 十六进制解码（manifest.sig 存的是 DER-hex）
pub fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if s.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let hi = (b[i] as char).to_digit(16)?;
        let lo = (b[i + 1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
        i += 2;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_roundtrip() {
        assert_eq!(hex_decode("deadBEEF").unwrap(), vec![0xde, 0xad, 0xbe, 0xef]);
        assert!(hex_decode("abc").is_none());
    }

    #[test]
    fn b64url_len() {
        // 43 字符 base64url → 32 字节
        assert_eq!(b64url_decode("Q_2m1bX6kZ_KzUeU9qTGLOSx7kiZ-s0ONetona2Mh80").unwrap().len(), 32);
    }

    #[test]
    fn has_key() {
        assert!(verifying_key().is_some(), "内置公钥构造失败");
    }

    /// 跨语言验证：Node 签的名，Rust 能验过。
    /// 这两个文件由 src/tools/sign-manifest.js 生成，路径相对包根（../../dist）。
    #[test]
    fn test_real_manifest() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mp = root.join("../../dist/releases/manifest.json");
        let sp = root.join("../../dist/releases/manifest.sig");
        if !mp.exists() || !sp.exists() {
            eprintln!("跳过：还没构建 manifest（先 node src/build.js --all && node src/tools/sign-manifest.js）");
            return;
        }
        let manifest = std::fs::read(&mp).expect("读 manifest");
        let sig_hex = std::fs::read_to_string(&sp).expect("读 sig");
        let sig = hex_decode(&sig_hex).expect("hex 解码");
        assert!(verify(&manifest, &sig), "Node 签名的 manifest 在 Rust 侧验签失败");

        // 篡改 1 字节必须验签失败
        let mut bad = manifest.clone();
        bad[0] = bad[0].wrapping_add(1);
        assert!(!verify(&bad, &sig), "篡改后仍验签通过——验签形同虚设");
    }
}
