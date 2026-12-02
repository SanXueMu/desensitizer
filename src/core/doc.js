/**
 * doc.js —— 旧版 .doc（Word 97-2003 二进制）读取
 *
 * .doc 是 CFB（复合文档）容器：文字躺在 WordDocument 流里，位置由 1Table/0Table
 * 流中的**分段表（piece table / CLX）**描述，每段可能是 8 位 cp1252 也可能是 UTF-16LE。
 * 这里的活儿只有一件：把正文按段落抽出来。
 *
 * 为什么不做「原位写回」：脱敏后文本长度会变，而 .doc 的 FIB、分段表、字符计数、
 * 目录页偏移全都依赖精确长度，改动长度等于重写整个二进制结构 —— 风险远大于收益。
 * 所以 .doc 的处理路径是：**抽文本 → 脱敏 → 重新生成 .docx**（保留段落，不保留排版）。
 * 输出扩展名也会跟着变成 .docx，避免"看起来还是 .doc 其实已被替换"的误解。
 *
 * 读取链：CFB → WordDocument / 1Table → FIB(fcClx) → CLX → PlcPcd → 逐段解码。
 * 解析失败时退回「FIB 的 fcMin..fcMac 区间按 UTF-16LE 粗抽」的兜底，
 * 抽不出像样文字则报错，让用户另存为 .docx —— 宁可不做，也不交出残缺文件。
 *
 * v3.3 新增。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? {
        docx: require('./docx.js'), text: require('./text.js'), rules: require('./rules.js'),
      }
      : { docx: (root.DZ = root.DZ || {}), text: root.DZ, rules: root.DZ }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const buildDocx = deps.docx.buildDocx;
  const processText = deps.text.processText;
  const NOG = deps.rules.NOG;

  const FREESECT = 0xFFFFFFFF;
  const ENDOFCHAIN = 0xFFFFFFFE;
  const MAXREGSECT = 0xFFFFFFFA;

  // ------------------------------------------------------------ CFB 容器

  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

  /**
   * 解析 CFB 复合文档，返回 { name -> Uint8Array }。
   * 只实现读，够用即可：FAT / MiniFAT / 目录项。
   */
  function readCfb(bytes) {
    if (bytes.length < 512 || u32(bytes, 0) !== 0xE011CFD0 || u32(bytes, 4) !== 0xE11AB1A1) {
      throw new Error('不是 Word 97-2003 复合文档');
    }

    const secSize = 1 << u16(bytes, 30);
    const miniSecSize = 1 << u16(bytes, 32);
    const dirStart = u32(bytes, 48);
    const miniCutoff = u32(bytes, 56);
    const miniFatStart = u32(bytes, 60);
    const difatStart = u32(bytes, 68);

    // 扇区号 n 的字节偏移：头部固定占 1 个扇区
    const secOff = function (n) { return (n + 1) * secSize; };

    // ---- DIFAT：头部 109 项 + 溢出扇区链 ----
    const fatSectors = [];
    for (let i = 0; i < 109; i++) {
      const v = u32(bytes, 76 + i * 4);
      if (v < MAXREGSECT) fatSectors.push(v);
    }
    let s = difatStart;
    let guard = 0;
    while (s < MAXREGSECT && guard++ < 4096) {
      const base = secOff(s);
      if (base + secSize > bytes.length) break;
      const per = secSize / 4 - 1;
      for (let i = 0; i < per; i++) {
        const v = u32(bytes, base + i * 4);
        if (v < MAXREGSECT) fatSectors.push(v);
      }
      s = u32(bytes, base + per * 4);
    }

    // ---- FAT ----
    const fat = [];
    for (let i = 0; i < fatSectors.length; i++) {
      const base = secOff(fatSectors[i]);
      if (base + secSize > bytes.length) continue;
      for (let k = 0; k < secSize / 4; k++) fat.push(u32(bytes, base + k * 4));
    }

    function chain(start) {
      const out = [];
      let cur = start;
      let n = 0;
      while (cur < MAXREGSECT && n++ < 1000000) {
        out.push(cur);
        cur = fat[cur] === undefined ? ENDOFCHAIN : fat[cur];
      }
      return out;
    }

    function readChain(start, size) {
      const secs = chain(start);
      const out = new Uint8Array(secs.length * secSize);
      let pos = 0;
      for (let i = 0; i < secs.length; i++) {
        const base = secOff(secs[i]);
        if (base >= bytes.length) break;
        const len = Math.min(secSize, bytes.length - base);
        out.set(bytes.subarray(base, base + len), pos);
        pos += len;
      }
      return size != null && size < out.length ? out.subarray(0, size) : out;
    }

    // ---- 目录 ----
    const dirBytes = readChain(dirStart, null);
    const entries = [];
    for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
      const type = dirBytes[off + 66];
      if (type === 0) continue;
      const nameLen = u16(dirBytes, off + 64);
      let name = '';
      const chars = Math.max(0, Math.min(nameLen, 64) / 2 - 1);
      for (let i = 0; i < chars; i++) {
        name += String.fromCharCode(u16(dirBytes, off + i * 2));
      }
      entries.push({
        name: name,
        type: type,
        start: u32(dirBytes, off + 116),
        size: u32(dirBytes, off + 120),
      });
    }

    const root = entries.filter(function (e) { return e.type === 5; })[0];
    const miniStream = root && root.start < MAXREGSECT ? readChain(root.start, root.size) : new Uint8Array(0);

    // ---- MiniFAT ----
    const miniFat = [];
    if (miniFatStart < MAXREGSECT) {
      const mb = readChain(miniFatStart, null);
      for (let i = 0; i + 4 <= mb.length; i += 4) miniFat.push(u32(mb, i));
    }

    function readMini(start, size) {
      const out = new Uint8Array(size);
      let pos = 0;
      let cur = start;
      let n = 0;
      while (pos < size && cur < MAXREGSECT && n++ < 1000000) {
        const base = cur * miniSecSize;
        const len = Math.min(miniSecSize, size - pos, Math.max(0, miniStream.length - base));
        if (len <= 0) break;
        out.set(miniStream.subarray(base, base + len), pos);
        pos += len;
        cur = miniFat[cur] === undefined ? ENDOFCHAIN : miniFat[cur];
      }
      return out;
    }

    const streams = new Map();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.type !== 2) continue;                      // 只要流
      if (e.size === 0) { streams.set(e.name, new Uint8Array(0)); continue; }
      streams.set(e.name, e.size < miniCutoff ? readMini(e.start, e.size) : readChain(e.start, e.size));
    }
    return streams;
  }

  // ------------------------------------------------------------ 分段表

  /** 解析 CLX，取出 PlcPcd 里的分段（cp 起点 / 长度 / 文件偏移 / 是否 8 位） */
  function parsePieceTable(clx) {
    let off = 0;
    while (off < clx.length) {
      const kind = clx[off];
      if (kind === 0x01) {                             // Prc：属性块，跳过
        if (off + 3 > clx.length) return null;
        off += 3 + u16(clx, off + 1);
        continue;
      }
      if (kind !== 0x02) return null;                  // 0x02 = Pcdt
      if (off + 5 > clx.length) return null;
      const lcb = u32(clx, off + 1);
      const plc = clx.subarray(off + 5, off + 5 + lcb);
      if (plc.length < 16) return null;

      const n = Math.floor((plc.length - 4) / 12);
      const pcdBase = (n + 1) * 4;
      const pieces = [];
      for (let i = 0; i < n; i++) {
        const o = pcdBase + i * 8;
        if (o + 8 > plc.length) break;
        const fcRaw = u32(plc, o + 2);
        const compressed = (fcRaw & 0x40000000) !== 0;
        const fc = compressed ? (fcRaw & 0x3FFFFFFF) / 2 : (fcRaw & 0x3FFFFFFF);
        pieces.push({
          cpStart: u32(plc, i * 4),
          cpEnd: u32(plc, (i + 1) * 4),
          fc: fc,
          compressed: compressed,
        });
      }
      return pieces;
    }
    return null;
  }

  // ------------------------------------------------------------ 文本清洗

  const CP1252 = (function () {
    try { return new TextDecoder('windows-1252'); } catch (e) { return null; }
  })();
  const UTF16 = new TextDecoder('utf-16le');
  const LATIN1 = new TextDecoder('latin1');

  /**
   * 把 .doc 的原始字符流整理成段落数组。
   * 控制符：\r 段落、\x07 单元格/行结束、\x0B 手动换行、\x0C 分页、\x0E 分栏
   *         \x13..\x15 域标记、\x01 图片、\x05 批注引用 —— 前一组转成换行，后一组丢掉。
   */
  function toParagraphs(raw) {
    let s = raw.replace(/\x13[^\x14\x15]*\x14/g, '');   // 域指令（超链接地址等）
    s = s.replace(/[\x13\x14\x15]/g, '');
    s = s.replace(/[\x00-\x08\x0E-\x12\x16-\x1F]/g, ''); // 图片、批注锚点等
    s = s.replace(/[\x07\x0B\x0C]/g, '\r');
    s = s.replace(/\x1E/g, '-').replace(/\x1F/g, '').replace(/\u00A0/g, ' ');
    const out = [];
    const parts = s.split('\r');
    for (let i = 0; i < parts.length; i++) {
      const t = parts[i].replace(/[ \t]+$/, '');
      out.push(t);
    }
    return out;
  }

  // ------------------------------------------------------------ 读取主流程

  /**
   * 从 .doc 抽出段落文本。
   * @param {Uint8Array} bytes
   * @returns {{paragraphs:string[], text:string, method:string}}
   */
  function docText(bytes) {
    const streams = readCfb(bytes);
    const wd = streams.get('WordDocument');
    if (!wd || wd.length < 512) throw new Error('文档里没有 WordDocument 流，可能不是 Word 文件');

    const nFib = u16(wd, 2);
    if (u16(wd, 0) !== 0xA5EC) throw new Error('Word 文件头签名不符，可能已损坏或加密');
    if (nFib < 0x00C1) {
      throw new Error('这是 Word 6.0/95 格式（nFib=0x' + nFib.toString(16) + '），请用 Word 另存为 .docx 后再处理');
    }

    const flags = u16(wd, 10);
    const tableName = (flags & 0x0200) ? '1Table' : '0Table';
    const table = streams.get(tableName) || streams.get(tableName === '0Table' ? '1Table' : '0Table');

    let paragraphs = null;
    let method = '';

    if (table && table.length > 430) {
      const fcClx = u32(wd, 418);
      const lcbClx = u32(wd, 422);
      if (fcClx + lcbClx <= table.length && lcbClx > 0) {
        const pieces = parsePieceTable(table.subarray(fcClx, fcClx + lcbClx));
        if (pieces && pieces.length) {
          let raw = '';
          let ok = true;
          for (let i = 0; i < pieces.length; i++) {
            const pc = pieces[i];
            const len = pc.cpEnd - pc.cpStart;
            if (len <= 0) continue;
            if (pc.compressed) {
              if (pc.fc + len > wd.length) { ok = false; break; }
              raw += (CP1252 || LATIN1).decode(wd.subarray(pc.fc, pc.fc + len));
            } else {
              if (pc.fc + len * 2 > wd.length) { ok = false; break; }
              raw += UTF16.decode(wd.subarray(pc.fc, pc.fc + len * 2));
            }
          }
          if (ok && raw) {
            paragraphs = toParagraphs(raw);
            method = 'piece-table';
          }
        }
      }
    }

    // 兜底：FIB 里的 fcMin..fcMac 区间按 UTF-16LE 粗抽
    if (!paragraphs) {
      const fcMin = u32(wd, 24);
      const fcMac = u32(wd, 28);
      if (fcMin > 0 && fcMac > fcMin && fcMac <= wd.length) {
        const raw = UTF16.decode(wd.subarray(fcMin, fcMac));
        const guess = toParagraphs(raw).filter(function (t) { return /[\u4e00-\u9fa5A-Za-z0-9]/.test(t); });
        if (guess.length >= 2) {
          paragraphs = guess;
          method = 'fallback';
        }
      }
    }

    if (!paragraphs) throw new Error('无法解析该 .doc 的正文（结构不标准或已加密），请用 Word 另存为 .docx 后再处理');

    // 去掉尾部整篇空白
    while (paragraphs.length && !paragraphs[paragraphs.length - 1].trim()) paragraphs.pop();

    return { paragraphs: paragraphs, text: paragraphs.join('\n'), method: method };
  }

  // ------------------------------------------------------------ 处理主流程

  function blockedError() {
    const err = new Error('文档内命中法定密级标识（国家秘密）——禁止使用AI处理【国家秘密】内容，已阻断且无强制处理通道');
    err.code = 'BLOCKED';
    return err;
  }

  /**
   * 段落级的脱敏 + 转存 docx。
   *
   * .doc、WPS 文字、RTF、以及「另存为 Web 页」的 HTML 伪装 .doc，
   * 到了这一步都已经变成"一串段落"，后续处理完全相同：逐段脱敏 → 生成 docx。
   * 抽段落的方式各不相同（见 pipeline 的 resolveKind），但落盘口径必须一致，
   * 所以统一收在这里，避免三条路径各自生成一种 docx。
   *
   * @param {string[]} paragraphs
   * @param {object} mapper
   * @param {{types?:string[]|Set<string>|null}} [opts]
   * @returns {Promise<{bytes:Uint8Array, changed:number, paragraphs:number}>}
   */
  async function processParagraphs(paragraphs, mapper, opts) {
    opts = opts || {};
    const types = opts.types
      ? (opts.types instanceof Set ? opts.types : new Set(opts.types))
      : null;

    // v3.4：国家秘密硬阻断，无强制处理通道
    if (NOG.classified.test(paragraphs.join('\n'))) {
      mapper.classifiedHit = true;
      mapper.record('国家秘密标识', '***（按策略不记录原文）');
      throw blockedError();
    }

    let changed = 0;
    const out = new Array(paragraphs.length);
    for (let i = 0; i < paragraphs.length; i++) {
      const src = paragraphs[i];
      if (!src) { out[i] = src; continue; }
      const opt = {};
      if (types) opt.types = types;
      if (opts.names && opts.names.length) opt.names = opts.names;
      const masked = processText(src, mapper, (types || opts.names) ? opt : undefined);
      out[i] = masked;
      if (masked !== src) changed += 1;
    }

    const docxBytes = await buildDocx(out);
    return { bytes: docxBytes, changed: changed, paragraphs: paragraphs.length };
  }

  /**
   * 处理 .doc：抽文本 → 脱敏 → 输出 .docx。
   * @param {ArrayBuffer|Uint8Array} input
   * @param {object} mapper
   * @param {(done:number,total:number,label:string)=>void} [onProgress]
   * @param {{types?:string[]|Set<string>|null}} [opts]
   */
  async function processDoc(input, mapper, onProgress, opts) {
    opts = opts || {};
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const types = opts.types || null;

    if (onProgress) onProgress(1, 3, '解析二进制结构');
    const doc = docText(bytes);

    if (onProgress) onProgress(2, 3, '脱敏 ' + doc.paragraphs.length + ' 段');
    const res = await processParagraphs(doc.paragraphs, mapper, { types: types });

    if (onProgress) onProgress(3, 3, '生成 docx');

    const notes = [
      '旧版 Word / WPS 文档（97-2003 二进制格式）已抽取正文转存为 .docx（保留段落与文字，不保留原排版、图片、表格线）',
      '共 ' + res.paragraphs + ' 段，其中 ' + res.changed + ' 段有改动',
    ];
    if (doc.method === 'fallback') {
      notes.push('分段表解析失败，已按兼容模式抽取正文，可能有少量乱序，外发前请抽查');
    }

    return {
      bytes: res.bytes,
      changed: res.changed,
      paragraphs: res.paragraphs,
      converted: true,
      notes: notes,
    };
  }

  return {
    processDoc: processDoc,
    processParagraphs: processParagraphs,
    docText: docText,
    readCfb: readCfb,
    parsePieceTable: parsePieceTable,
    toParagraphs: toParagraphs,
  };
});
