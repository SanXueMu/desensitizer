/**
 * secretbox.js —— 密钥/口令原文的加密封存与解封（WebCrypto，零依赖）
 *
 * 背景：密钥/口令按策略不记原文，因此「导出映射表」永远不会把密码带出去。
 * 代价是这类字段无法还原。用户确实需要还原时，可以显式开启封存：
 * 原文用口令派生出的密钥加密后写进映射表，还原时凭同一口令解出。
 *
 * 密文格式：ENCv1.<iterations>.<saltB64>.<ivB64>.<ctB64>
 *   iterations —— PBKDF2 次数，随密文走，将来调参不影响旧文件
 *   salt       —— 16 字节，同一批次共用（派生只做一次）
 *   iv         —— 12 字节，每条独立（GCM 要求，重用会泄漏明文异或）
 *   ct         —— AES-256-GCM 密文，末尾 16 字节是认证标签
 *
 * 认证明文：口令错或密文被改动时，GCM 解密会抛 OperationError，
 * 因此不需要另外存校验值——解不开就说明口令不对或文件被动过。
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign((root.DZ = root.DZ || {}), mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PREFIX = 'ENCv1';
  const ITERATIONS = 600000;      // OWASP 2023 对 PBKDF2-SHA256 的推荐值
  const SALT_BYTES = 16;
  const IV_BYTES = 12;
  const MIN_PASSWORD = 8;

  function getCrypto() {
    const c = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
    if (!c || !c.subtle) throw new Error('当前环境不支持 WebCrypto，无法加密/解密');
    return c;
  }

  // ---------------------------------------------------------------- base64
  function b64encode(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    if (typeof btoa === 'function') return btoa(s);
    return Buffer.from(bytes).toString('base64');
  }

  function b64decode(str) {
    let bin;
    if (typeof atob === 'function') bin = atob(str);
    else bin = Buffer.from(str, 'base64').toString('binary');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // ---------------------------------------------------------------- 派生
  const keyCache = new Map();     // password|iter|saltB64 -> CryptoKey

  async function deriveKey(password, salt, iterations) {
    const cacheKey = password + '|' + iterations + '|' + b64encode(salt);
    const hit = keyCache.get(cacheKey);
    if (hit) return hit;

    const c = getCrypto();
    const base = await c.subtle.importKey(
      'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']
    );
    const key = await c.subtle.deriveKey(
      { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    keyCache.set(cacheKey, key);
    return key;
  }

  function clearKeyCache() { keyCache.clear(); }

  // ---------------------------------------------------------------- 封存
  function isSealed(v) {
    return typeof v === 'string' && v.indexOf(PREFIX + '.') === 0;
  }

  async function sealText(key, salt, plain) {
    const c = getCrypto();
    const iv = c.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = await c.subtle.encrypt(
      { name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(plain)
    );
    return [
      PREFIX, String(ITERATIONS), b64encode(salt), b64encode(iv),
      b64encode(new Uint8Array(ct)),
    ].join('.');
  }

  async function openText(password, enc) {
    if (!isSealed(enc)) throw new Error('不是加密条目');
    const p = enc.split('.');
    if (p.length !== 5) throw new Error('密文格式不完整');
    const iterations = parseInt(p[1], 10);
    if (!iterations || iterations < 1000) throw new Error('密文参数异常');

    const salt = b64decode(p[2]);
    const iv = b64decode(p[3]);
    const ct = b64decode(p[4]);
    const key = await deriveKey(password, salt, iterations);

    let buf;
    try {
      buf = await getCrypto().subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, ct);
    } catch (e) {
      // GCM 认证失败：口令不对，或密文被改过
      throw new Error('口令不正确，或映射表已被改动');
    }
    return new TextDecoder().decode(buf);
  }

  // ---------------------------------------------------------------- 批量
  /**
   * 把 mapper 里所有未封存的密钥原文加密。
   * original 已含 *** 占位说明的（未开启封存时生成的老记录）会跳过。
   * @returns {Promise<number>} 实际封存的条数
   */
  async function sealMapper(mapper, password) {
    if (!password || password.length < MIN_PASSWORD) {
      throw new Error('口令至少 ' + MIN_PASSWORD + ' 位');
    }
    const c = getCrypto();
    const salt = c.getRandomValues(new Uint8Array(SALT_BYTES));
    const key = await deriveKey(password, salt, ITERATIONS);

    let n = 0;
    for (const rec of mapper.records.values()) {
      if (rec.type !== '密钥/口令') continue;
      const v = rec.original;
      if (!v || isSealed(v)) continue;
      if (v.indexOf('***') === 0) continue;        // 占位说明，本就没有原文
      rec.original = await sealText(key, salt, v);
      rec.sealed = true;
      n += 1;
    }
    return n;
  }

  /**
   * 解密一批 entries（来自 parseMappingCSV）。
   * 返回 { entries: 新数组, opened: 成功数, failed: 失败明细 }。
   * 失败的条目保留原样，由调用方决定如何提示。
   */
  async function openEntries(entries, password) {
    const out = [];
    const failed = [];
    let opened = 0;

    for (const e of entries) {
      if (!isSealed(e.original)) { out.push(e); continue; }
      try {
        const plain = await openText(password, e.original);
        out.push(Object.assign({}, e, { original: plain, decrypted: true }));
        opened += 1;
      } catch (err) {
        failed.push({ entry: e, error: err.message });
        out.push(e);
      }
    }
    return { entries: out, opened: opened, failed: failed };
  }

  /** 统计一批 entries 里有多少条是加密的（供界面判断是否要问口令） */
  function countSealed(entries) {
    let n = 0;
    for (const e of entries) if (isSealed(e.original)) n += 1;
    return n;
  }

  return {
    PREFIX: PREFIX,
    ITERATIONS: ITERATIONS,
    MIN_PASSWORD: MIN_PASSWORD,
    isSealed: isSealed,
    sealText: sealText,
    openText: openText,
    sealMapper: sealMapper,
    openEntries: openEntries,
    countSealed: countSealed,
    deriveKey: deriveKey,
    clearKeyCache: clearKeyCache,
  };
});
