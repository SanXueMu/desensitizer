/**
 * zip.js —— 极简 ZIP 读写（仅用平台内置的 Compression Streams，零第三方依赖）
 *
 * 读：支持 store(0) 与 deflate(8)，供 xlsx 解析；以中央目录为准取偏移，兼容带数据描述符的文件。
 * 写：优先 deflate-raw，不可用时自动退回 store，供 xlsx 回写与"打包下载"使用。
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign((root.DZ = root.DZ || {}), mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SIG_LOCAL = 0x04034b50;
  const SIG_CENTRAL = 0x02014b50;
  const SIG_EOCD = 0x06054b50;

  const CRC_TABLE = (function () {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function hasCompressionStream() {
    return typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
  }

  async function inflateRaw(bytes) {
    if (!hasCompressionStream()) throw new Error('当前浏览器不支持 DecompressionStream，无法解析 xlsx');
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function deflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /**
   * 解包 zip。
   * @param {ArrayBuffer|Uint8Array} input
   * @returns {Promise<Map<string, Uint8Array>>} 保持中央目录中的顺序
   */
  async function unzip(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    let eocd = -1;
    const minPos = Math.max(0, bytes.length - 65558);
    for (let i = bytes.length - 22; i >= minPos; i--) {
      if (dv.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 xlsx / zip 文件（未找到中央目录）');

    const count = dv.getUint16(eocd + 10, true);
    let off = dv.getUint32(eocd + 16, true);
    if (off === 0xffffffff) throw new Error('暂不支持 ZIP64 格式的文件');

    const files = new Map();
    const decoder = new TextDecoder('utf-8');

    for (let n = 0; n < count; n++) {
      if (off + 46 > bytes.length || dv.getUint32(off, true) !== SIG_CENTRAL) break;
      const method = dv.getUint16(off + 10, true);
      const csize = dv.getUint32(off + 20, true);
      const fnLen = dv.getUint16(off + 28, true);
      const exLen = dv.getUint16(off + 30, true);
      const cmLen = dv.getUint16(off + 32, true);
      const lho = dv.getUint32(off + 42, true);
      const name = decoder.decode(bytes.subarray(off + 46, off + 46 + fnLen));

      const lfnLen = dv.getUint16(lho + 26, true);
      const lexLen = dv.getUint16(lho + 28, true);
      const start = lho + 30 + lfnLen + lexLen;
      const raw = bytes.subarray(start, start + csize);
      files.set(name, method === 0 ? raw : await inflateRaw(raw));

      off += 46 + fnLen + exLen + cmLen;
    }
    return files;
  }

  /**
   * 只读中央目录里的文件名清单，不解压任何数据。
   * 用于「扩展名不可信」时的内容嗅探：判断一个 zip 是不是 OOXML 文档，
   * 只需要知道里面有没有 word/document.xml，不必付解压的代价（大文件尤其重要）。
   * @param {ArrayBuffer|Uint8Array} input
   * @returns {string[]} 中央目录中的条目名（顺序保持）
   */
  function zipNames(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    let eocd = -1;
    const minPos = Math.max(0, bytes.length - 65558);
    for (let i = bytes.length - 22; i >= minPos; i--) {
      if (dv.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
    }
    if (eocd < 0) return [];

    const count = dv.getUint16(eocd + 10, true);
    let off = dv.getUint32(eocd + 16, true);
    if (off === 0xffffffff) return [];

    const names = [];
    const decoder = new TextDecoder('utf-8');
    for (let n = 0; n < count; n++) {
      if (off + 46 > bytes.length || dv.getUint32(off, true) !== SIG_CENTRAL) break;
      const fnLen = dv.getUint16(off + 28, true);
      const exLen = dv.getUint16(off + 30, true);
      const cmLen = dv.getUint16(off + 32, true);
      names.push(decoder.decode(bytes.subarray(off + 46, off + 46 + fnLen)));
      off += 46 + fnLen + exLen + cmLen;
    }
    return names;
  }

  /**
   * 打包 zip。
   * @param {Array<{name:string, data:Uint8Array}>} entries
   * @returns {Promise<Uint8Array>}
   */
  async function createZip(entries) {
    const now = new Date();
    const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
    const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
    const canDeflate = hasCompressionStream();

    const chunks = [];
    const central = [];
    let offset = 0;
    const enc = new TextEncoder();

    for (const entry of entries) {
      const nameBytes = enc.encode(entry.name);
      const data = entry.data || new Uint8Array(0);
      const crc = crc32(data);

      let method = 0;
      let payload = data;
      if (data.length > 0 && canDeflate) {
        const packed = await deflateRaw(data);
        if (packed.length < data.length) { method = 8; payload = packed; }
      }

      const local = new Uint8Array(30 + nameBytes.length);
      const ldv = new DataView(local.buffer);
      ldv.setUint32(0, SIG_LOCAL, true);
      ldv.setUint16(4, 20, true);
      ldv.setUint16(6, 0x0800, true);   // UTF-8 文件名标记位
      ldv.setUint16(8, method, true);
      ldv.setUint16(10, dosTime, true);
      ldv.setUint16(12, dosDate, true);
      ldv.setUint32(14, crc, true);
      ldv.setUint32(18, payload.length, true);
      ldv.setUint32(22, data.length, true);
      ldv.setUint16(26, nameBytes.length, true);
      ldv.setUint16(28, 0, true);
      local.set(nameBytes, 30);

      chunks.push(local, payload);

      const cd = new Uint8Array(46 + nameBytes.length);
      const cdv = new DataView(cd.buffer);
      cdv.setUint32(0, SIG_CENTRAL, true);
      cdv.setUint16(4, 20, true);
      cdv.setUint16(6, 20, true);
      cdv.setUint16(8, 0x0800, true);
      cdv.setUint16(10, method, true);
      cdv.setUint16(12, dosTime, true);
      cdv.setUint16(14, dosDate, true);
      cdv.setUint32(16, crc, true);
      cdv.setUint32(20, payload.length, true);
      cdv.setUint32(24, data.length, true);
      cdv.setUint16(28, nameBytes.length, true);
      cdv.setUint32(42, offset, true);
      cd.set(nameBytes, 46);
      central.push(cd);

      offset += local.length + payload.length;
    }

    const cdSize = central.reduce(function (a, c) { return a + c.length; }, 0);
    const eocd = new Uint8Array(22);
    const edv = new DataView(eocd.buffer);
    edv.setUint32(0, SIG_EOCD, true);
    edv.setUint16(8, entries.length, true);
    edv.setUint16(10, entries.length, true);
    edv.setUint32(12, cdSize, true);
    edv.setUint32(16, offset, true);

    const total = offset + cdSize + 22;
    const outBuf = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) { outBuf.set(c, pos); pos += c.length; }
    for (const c of central) { outBuf.set(c, pos); pos += c.length; }
    outBuf.set(eocd, pos);
    return outBuf;
  }

  return {
    unzip: unzip,
    zipNames: zipNames,
    createZip: createZip,
    crc32: crc32,
    hasCompressionStream: hasCompressionStream
  };
});
