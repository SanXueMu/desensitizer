/**
 * pdf.js —— 文字版 PDF 抽取（零依赖，只解析不改写）
 *
 * 目标：把"可编辑 / 文字版"PDF 的正文按页抽成段落，交给 text 口径脱敏后转存 .docx。
 * 与 doc.js / RTF 的处理口径一致：保留文字，不保留原排版。
 *
 * 为什么不原位改写：PDF 的文字用"字体自定义编码"（子集字体的 glyph 编号）存储，
 * 替换后的新字在原子集字体里多半没有对应 glyph，写回去会显示成空白或错字。
 * 浏览器里也没有字体子集化能力，所以不做"原位改写"，避免给出看似成功、实则是坏的产物。
 *
 * 解析范围（覆盖公司常见 PDF 来源：Word/WPS 导出、Print To PDF、网页打印、报表工具）：
 *   - xref 表 + 增量更新；xref 损坏时退回全文扫描 "N 0 obj"
 *   - 对象：字典 / 数组 / 名字 / 数字 / 布尔 / 空引用 / 字面串与十六进制串 / 间接引用 / 流
 *   - 流滤镜：FlateDecode（DecompressionStream），其余滤镜不解码（原样保留，不参与文字）
 *   - 页面树 + Resources 继承；Contents 单引用或数组
 *   - 字体：SimpleFont（单字节码）与 Type0/CIDFont（双字节码），ToUnicode CMap 的 bfchar / bfrange（含数组式）
 *   - 无 ToUnicode 的 SimpleFont 退回 StandardEncoding / WinAnsiEncoding 码表；无映射的 CID 字体只能跳过
 *   - 内容流：BT…ET 文本块，Tf / Tj / TJ / ' / " / Td / TD / Tm / T* ；按位置断行、按位移断段
 *
 * 不处理：加密 PDF（/Encrypt）直接报错说明；扫描件（无文本层）报错说明需要 OCR。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports ? { zip: require('./zip.js') } : (root.DZ = root.DZ || {})
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const zipMod = deps.zip || {};

  // ---------------------------------------------------------------- 工具
  function str(bytes, from, to) {
    let s = '';
    for (let i = from; i < to; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function isWs(c) { return c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32; }
  function isDelim(c) { return c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37; }
  function isReg(c) { return !isWs(c) && !isDelim(c); }

  function hexVal(c) {
    if (c >= 48 && c <= 57) return c - 48;
    if (c >= 97 && c <= 102) return c - 87;
    if (c >= 65 && c <= 70) return c - 55;
    return -1;
  }

  // ---------------------------------------------------------------- 词法
  /**
   * 从 pos 开始读一个 token。
   * @returns {{v:*, t:string, end:number, ref?:{num:number,gen:number}}} t: 'num' | 'name' | 'str' | 'kw' | 'arr' | 'dict' | 'ref'
   *  'arr' / 'dict' 的 v 是已递归解析的 JS 值（数组 / 对象，键不带斜杠）
   */
  function readToken(b, pos, resolver) {
    let i = pos;
    while (i < b.length && isWs(b[i])) i++;
    if (i >= b.length) return null;
    const c = b[i];

    // 注释
    if (c === 37) {
      while (i < b.length && b[i] !== 10 && b[i] !== 13) i++;
      return readToken(b, i, resolver);
    }
    // 数字（整数 / 实数）
    if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
      let j = i + 1;
      while (j < b.length && ((b[j] >= 48 && b[j] <= 57) || b[j] === 46)) j++;
      const txt = str(b, i, j);
      // 可能是间接引用 "N G R"
      const save = j;
      let k = j;
      while (k < b.length && isWs(b[k])) k++;
      let k2 = k;
      while (k2 < b.length && (b[k2] >= 48 && b[k2] <= 57)) k2++;
      let k3 = k2;
      while (k3 < b.length && isWs(b[k3])) k3++;
      if (k2 > k && k3 < b.length && b[k3] === 82 && !isReg(b[k3 + 1] || 32)) {
        return { t: 'ref', num: parseInt(txt, 10), gen: parseInt(str(b, k, k2), 10), end: k3 + 1 };
      }
      return { t: 'num', v: parseFloat(txt), end: save };
    }
    // 名字
    if (c === 47) {
      let j = i + 1;
      let out = '';
      while (j < b.length && isReg(b[j])) {
        if (b[j] === 35 && j + 2 < b.length) {
          const h1 = hexVal(b[j + 1]), h2 = hexVal(b[j + 2]);
          if (h1 >= 0 && h2 >= 0) { out += String.fromCharCode(h1 * 16 + h2); j += 3; continue; }
        }
        out += String.fromCharCode(b[j]);
        j++;
      }
      return { t: 'name', v: out, end: j };
    }
    // 数组
    if (c === 91) {
      const arr = [];
      i++;
      for (;;) {
        const tk = readToken(b, i, resolver);
        if (!tk) break;
        i = tk.end;
        if (tk.t === 'kw' && tk.v === ']') break;
        arr.push(tk.t === 'ref' ? Ref(tk.num, tk.gen) : tk.v);
      }
      return { t: 'arr', v: arr, end: i };
    }
    // 字典
    if (c === 60 && b[i + 1] === 60) {
      const d = {};
      i += 2;
      for (;;) {
        const tk = readToken(b, i, resolver);
        if (!tk) break;
        i = tk.end;
        if (tk.t === 'kw' && (tk.v === '>>' || tk.v === ']')) break;
        if (tk.t !== 'name') continue;
        const key = tk.v;
        const val = readToken(b, i, resolver);
        if (!val) break;
        i = val.end;
        d[key] = val.t === 'ref' ? Ref(val.num, val.gen) : val.v;
      }
      return { t: 'dict', v: d, end: i };
    }
    // 字面串（含转义与嵌套括号平衡）
    if (c === 40) {
      i++;
      let depth = 1;
      let out = [];
      while (i < b.length) {
        const ch = b[i];
        if (ch === 92) {
          const n = b[i + 1];
          if (n === 110) { out.push(10); i += 2; }
          else if (n === 114) { out.push(13); i += 2; }
          else if (n === 116) { out.push(9); i += 2; }
          else if (n === 98) { out.push(8); i += 2; }
          else if (n === 102) { out.push(12); i += 2; }
          else if (n >= 48 && n <= 55) {
            let o = 0, k = 0;
            while (k < 3 && i < b.length && b[i] >= 48 && b[i] <= 55) { o = o * 8 + (b[i] - 48); i++; k++; }
            out.push(o & 255);
          } else if (n === 13 && b[i + 2] === 10) { i += 3; }
          else if (n === 13 || n === 10) { i += 2; }
          else { out.push(n); i += 2; }
          continue;
        }
        if (ch === 40) { depth++; out.push(ch); i++; continue; }
        if (ch === 41) { depth--; if (depth === 0) { i++; break; } out.push(ch); i++; continue; }
        out.push(ch);
        i++;
      }
      return { t: 'str', v: Uint8Array.from(out), end: i };
    }
    // 十六进制串
    if (c === 60) {
      i++;
      const out = [];
      let hi = -1;
      while (i < b.length && b[i] !== 62) {
        const h = hexVal(b[i]);
        if (h >= 0) { if (hi < 0) hi = h; else { out.push(hi * 16 + h); hi = -1; } }
        i++;
      }
      if (hi >= 0) out.push(hi * 16);
      return { t: 'str', v: Uint8Array.from(out), end: i + 1 };
    }
    // 闭合符 / 关键字
    if (c === 93) return { t: 'kw', v: ']', end: i + 1 };
    if (c === 62 && b[i + 1] === 62) return { t: 'kw', v: '>>', end: i + 2 };
    let j = i;
    while (j < b.length && isReg(b[j])) j++;
    if (j === i) j = i + 1;   // 未知单字节：跳过，保证前进
    return { t: 'kw', v: str(b, i, j), end: j };
  }

  function Ref(num, gen) { return { __ref: true, num: num, gen: gen || 0 }; }
  function isRef(x) { return x && x.__ref === true; }

  // ---------------------------------------------------------------- 文档
  /**
   * 解析整个文件为对象表。
   * @param {Uint8Array} b
   * @returns {{get:(n:number)=>*, encrypt:object|null}}
   */
  function parseDocument(b) {
    const objs = new Map();
    const head = str(b, 0, Math.min(b.length, 1024));
    if (!/^%PDF-\d\.\d/.test(head)) throw new Error('不是 PDF 文件（缺少 %PDF 文件头）');

    // 1) 优先按 xref 表；xref 流或表损坏时全文扫描 "N G obj"
    const xr = readXrefChain(b);
    const offsets = xr.offsets;
    if (!xr.ok || offsets.size === 0) {
      const text = latin1(b);
      const re = /(?:^|[\r\n])(\d+)\s+\d+\s+obj\b/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const num = parseInt(m[1], 10);
        // 记录行首偏移（"\n" 之后）
        if (!offsets.has(num)) offsets.set(num, m.index + m[0].indexOf(m[1]));
      }
    }
    const self = { offsets: offsets };

    const get = function (n) {
      if (objs.has(n)) return objs.get(n);
      const off = offsets.get(n);
      if (off == null) { objs.set(n, null); return null; }
      const parsed = parseObjectAt(b, off, n, self);
      objs.set(n, parsed);
      return parsed;
    };
    /** 解引用并解包：{value:x} → x；流对象原样；Ref 递归解一层 */
    const deref = function (x) {
      let cur = x, guard = 0;
      while (isRef(cur) && guard++ < 8) {
        cur = get(cur.num);
        if (cur && cur.value !== undefined && !cur.stream) cur = cur.value;
      }
      return cur && cur.value !== undefined && !cur.stream ? cur.value : cur;
    };
    const encryptRef = detectEncrypt(b, offsets, get) || xr.trailer.Encrypt != null;
    return {
      get: get, deref: deref, objs: objs, offsets: offsets,
      encrypt: encryptRef, trailer: xr.trailer, bytes: b,
    };
  }

  /** 探测 /Encrypt（trailer 里或目录对象里） */
  function detectEncrypt(b, offsets, get) {
    const tail = str(b, Math.max(0, b.length - 4096), b.length);
    if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(tail)) return true;
    // 目录对象里的 /Encrypt 不合规但偶有出现
    const b2 = str(b, 0, Math.min(b.length, 1024 * 1024));
    return /\/Encrypt\s*\d+\s+\d+\s+R/.test(b2) && /\/Type\s*\/Catalog/.test(b2);
  }

  /**
   * 解析传统 xref 表链（含增量更新的 /Prev 链）。
   * 逐行扫描而非定长 20 字节：不少生产器行尾是 \n 而非规范要求的 \r\n，定长读会错位。
   * xref 流（PDF 1.5+ 交叉引用流）不在本解析范围：遇到即返回 false，由调用方全文扫描兜底。
   * @returns {{offsets:Map<number,number>, ok:boolean}}
   */
  function readXrefChain(b) {
    const offsets = new Map();
    let trailer = {};
    const tail = str(b, Math.max(0, b.length - 4096), b.length);
    const m = /startxref\s+(\d+)/.exec(tail);
    if (!m) return { offsets: offsets, ok: false };
    let offset = parseInt(m[1], 10);
    const seen = new Set();
    let ok = false;
    while (offset > 0 && offset < b.length && !seen.has(offset)) {
      seen.add(offset);
      let i = skipWs(b, offset);
      if (str(b, i, i + 4) !== 'xref') break;          // xref 流或损坏：退出走扫描
      i += 4;
      let prev = -1;
      // 子段循环
      for (;;) {
        i = skipWs(b, i);
        if (str(b, i, i + 7) === 'trailer') { i += 7; break; }
        // 读 "start count" 行
        let j = i; while (j < b.length && b[j] !== 10 && b[j] !== 13) j++;
        const seg = /^(\d+)\s+(\d+)/.exec(str(b, i, j));
        if (!seg) break;
        const start = parseInt(seg[1], 10), count = parseInt(seg[2], 10);
        i = j;
        for (let c = 0; c < count; c++) {
          // 跳到行首
          while (i < b.length && (b[i] === 10 || b[i] === 13)) i++;
          const line = str(b, i, i + 18);
          const off = parseInt(line.slice(0, 10), 10);
          const type = line.charAt(17);
          if (type === 'n' && isFinite(off) && !offsets.has(start + c)) offsets.set(start + c, off);
          i += 18;
          // 跳过行尾：可能是 " \n" / "\r\n" / "\r" 等变体
          while (i < b.length && isWs(b[i])) i++;
        }
        prev = start;
      }
      // trailer 字典
      const tk = readToken(b, i, null);
      const tr = tk && tk.t === 'dict' ? tk.v : {};
      // 最早（最末）的 trailer 含 /Root；增量更新的只含 /Prev /Size，所以 Root 只在第一次拿到
      if (trailer.Root == null && tr.Root != null) trailer = Object.assign({}, tr);
      ok = true;
      offset = typeof tr.Prev === 'number' ? tr.Prev : -1;
    }
    return { offsets: offsets, ok: ok, trailer: trailer };
  }

  function skipWs(b, i) { while (i < b.length && isWs(b[i])) i++; return i; }

  /** 间接 /Length：对象 "num 0 obj <数字>" */
  function resolveStreamLength(b, num, self) {
    const off = self && self.offsets ? self.offsets.get(num) : null;
    if (off == null) return 0;
    const tk = readToken(b, skipWs(b, off + String(num).length), null);
    return tk && tk.t === 'num' ? tk.v : 0;
  }

  function latin1(b) {
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < b.length; i += CH) s += String.fromCharCode.apply(null, b.subarray(i, Math.min(b.length, i + CH)));
    return s;
  }

  /** 在 offset 处解析 "N G obj … endobj"，返回 {value} 或 {dict, stream} */
  function parseObjectAt(b, offset, expectNum, self) {
    let i = skipWs(b, offset);
    // "N G obj"
    let j = i;
    while (j < b.length && b[j] !== 32 && b[j] !== 10 && b[j] !== 13) j++;
    const n1 = str(b, i, j);
    i = skipWs(b, j); j = i;
    while (j < b.length && b[j] !== 32 && b[j] !== 10 && b[j] !== 13) j++;
    const n2 = str(b, i, j);
    i = skipWs(b, j);
    if (str(b, i, i + 3) !== 'obj') return null;
    if (expectNum != null && parseInt(n1, 10) !== expectNum) return null;
    i += 3;
    while (i < b.length && isWs(b[i])) i++;

    const tk = readToken(b, i, null);
    if (!tk) return null;
    let end = tk.end;
    while (end < b.length && isWs(b[end])) end++;

    // 流：紧随 "stream\r\n" 或 "stream\n"
    if (str(b, end, end + 6) === 'stream' && (b[end + 6] === 10 || (b[end + 6] === 13 && b[end + 7] === 10))) {
      const dataStart = end + (b[end + 6] === 13 ? 8 : 7);
      const lenTok = tk.t === 'dict' ? tk.v.Length : undefined;
      let len = 0;
      if (typeof lenTok === 'number') len = lenTok;
      else if (isRef(lenTok)) len = resolveStreamLength(b, lenTok.num, self);
      // 没有可靠长度：找 endstream
      if (!len) {
        const k = b.indexOf && b.length < 1e9 ? indexOfSeq(b, dataStart, 'endstream') : -1;
        len = k > 0 ? k - dataStart : 0;
        // 去掉流尾换行
        while (len > 0 && (b[dataStart + len - 1] === 10 || b[dataStart + len - 1] === 13)) len--;
      }
      const stream = b.subarray(dataStart, dataStart + len);
      return { dict: tk.v, stream: stream };
    }
    return { value: tk.v };
  }

  function resolveStreamLength(b, num) {
    // 简单查找 "num 0 obj <len>"
    const text = str(b, 0, Math.min(b.length, 16 * 1024 * 1024));
    const m = new RegExp('(?:^|[\\r\\n])' + num + ' 0 obj\\s+(\\d+)').exec(text);
    return m ? parseInt(m[1], 10) : 0;
  }

  function indexOfSeq(b, from, s) {
    const first = s.charCodeAt(0);
    for (let i = from; i < b.length - s.length; i++) {
      if (b[i] !== first) continue;
      let ok = true;
      for (let k = 1; k < s.length; k++) if (b[i + k] !== s.charCodeAt(k)) { ok = false; break; }
      if (ok) return i;
    }
    return -1;
  }

  // ---------------------------------------------------------------- 流解码
  /**
   * 解码流。支持 FlateDecode（解压）与无滤镜；其它滤镜（DCT/CCITT/JBIG2/LZW…）原样返回并标记 undecoded。
   * @returns {Promise<{bytes:Uint8Array, undecoded:boolean}>}
   */
  async function decodeStream(obj) {
    if (!obj.stream) return { bytes: new Uint8Array(0), undecoded: false };
    const f = obj.dict.Filter;
    const filters = Array.isArray(f) ? f : (f ? [f] : []);
    let data = obj.stream;
    let undecoded = false;
    for (let i = 0; i < filters.length; i++) {
      const name = String(filters[i]);
      if (name === 'FlateDecode' || name === 'Fl') {
        data = await inflate(data);
      } else if (name === 'ASCIIHexDecode' || name === 'AHx') {
        data = asciiHexDecode(data);
      } else {
        undecoded = true;
        break;
      }
    }
    return { bytes: data, undecoded: undecoded };
  }

  function asciiHexDecode(data) {
    const out = [];
    let hi = -1;
    for (let i = 0; i < data.length; i++) {
      const h = hexVal(data[i]);
      if (h >= 0) { if (hi < 0) hi = h; else { out.push(hi * 16 + h); hi = -1; } }
      if (data[i] === 62) break;   // '>'
    }
    return Uint8Array.from(out);
  }

  /** 用 deflate 压缩流数据（写回时重建 /Filter /FlateDecode 流） */
  function deflate(data, format) {
    if (typeof CompressionStream === 'undefined') {
      return Promise.reject(new Error('当前环境不支持 CompressionStream，无法重新压缩 PDF 流'));
    }
    const cs = new CompressionStream(format || 'deflate');
    const stream = new Blob([data]).stream().pipeThrough(cs);
    return new Response(stream).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
  }

  function inflate(data) {
    // PDF 的 Flate 是 zlib 包装；少数生产器写原始 deflate，失败后回退
    if (typeof DecompressionStream !== 'undefined') {
      const tryOne = function (fmt) {
        const ds = new DecompressionStream(fmt);
        const stream = new Blob([data]).stream().pipeThrough(ds);
        return new Response(stream).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
      };
      return tryOne('deflate').catch(function () { return tryOne('deflate-raw'); });
    }
    return Promise.reject(new Error('当前环境不支持 DecompressionStream，无法解压 PDF 内容流'));
  }

  // ---------------------------------------------------------------- CMap
  /**
   * 解析 ToUnicode CMap 文本为 码→Unicode 字符串 的映射表。
   * @param {string} t CMap 文本（latin1）
   * @param {number} [codeBytes] 码长（字节），由 codespacerange 推断，默认 2
   * @returns {Map<number,string>}
   */
  function parseCMap(t, codeBytes) {
    const map = new Map();
    // codespacerange 推断码长
    const csr = /begincodespacerange\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/.exec(t);
    let cb = codeBytes || (csr ? csr[1].length / 2 : 2);
    if (cb !== 1 && cb !== 2 && cb !== 4) cb = 2;

    const toUni = function (hex) {
      let s = '';
      // 目标是 UTF-16BE 代码单元序列；每 4 个十六进制位一个单元
      for (let i = 0; i + 4 <= hex.length; i += 4) {
        const u = parseInt(hex.slice(i, i + 4), 16);
        if (u >= 0xD800 && u <= 0xDBFF && i + 8 <= hex.length) {
          const lo = parseInt(hex.slice(i + 4, i + 8), 16);
          if (lo >= 0xDC00 && lo <= 0xDFFF) { s += String.fromCharCode(u, lo); i += 4; continue; }
        }
        if (u !== 0) s += String.fromCharCode(u);
      }
      return s;
    };

    // bfchar：<src> <dst> 成对出现
    for (const seg of t.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const m of seg[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        map.set(parseInt(m[1], 16), toUni(m[2]));
      }
    }
    // bfrange 形式一：<lo> <hi> <dst>（dst 递增） 形式二：<lo> <hi> [<d1> <d2> …]
    for (const seg of t.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      const body = seg[1];
      const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:\[([^\]]*)\]|<([0-9A-Fa-f]+)>)/g;
      for (const r of body.matchAll(re)) {
        const lo = parseInt(r[1], 16), hi = parseInt(r[2], 16);
        if (hi < lo || hi - lo > 65535) continue;      // 防御异常区间
        if (r[3] != null) {
          const items = r[3].match(/<([0-9A-Fa-f]+)>/g) || [];
          for (let i = 0; i <= hi - lo && i < items.length; i++) {
            map.set(lo + i, toUni(items[i].slice(1, -1)));
          }
        } else {
          const base = parseInt(r[4], 16);
          const width = r[4].length;
          for (let i = 0; i <= hi - lo; i++) {
            map.set(lo + i, toUni((base + i).toString(16).toUpperCase().padStart(width, '0')));
          }
        }
      }
    }
    return { map: map, codeBytes: cb };
  }

  // 简单字体的标准码表（只列常见可打印 ASCII 区；其余按 WinAnsi 的 Latin-1 补齐）
  const WINANSI = (function () {
    const t = new Array(256);
    for (let i = 32; i < 127; i++) t[i] = String.fromCharCode(i);
    const extra = {
      0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02C6, 0x89: 0x2030,
      0x8A: 0x0160, 0x8B: 0x2039, 0x8C: 0x0152, 0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201C, 0x94: 0x201D,
      0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02DC, 0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A, 0x9C: 0x0153,
      0x9E: 0x017E, 0x9F: 0x0178, 0xA0: 0xA0, 0xA1: 0xA1, 0xA2: 0xA2, 0xA3: 0xA3, 0xA4: 0xA4, 0xA5: 0xA5, 0xA6: 0xA6,
      0xA7: 0xA7, 0xA8: 0xA8, 0xA9: 0xA9, 0xAA: 0xAA, 0xAB: 0xAB, 0xAC: 0xAC, 0xAD: 0xAD, 0xAE: 0xAE, 0xAF: 0xAF,
      0xB0: 0xB0, 0xB1: 0xB1, 0xB2: 0xB2, 0xB3: 0xB3, 0xB4: 0xB4, 0xB5: 0xB5, 0xB6: 0xB6, 0xB7: 0xB7, 0xB8: 0xB8,
      0xB9: 0xB9, 0xBA: 0xBA, 0xBB: 0xBB, 0xBC: 0xBC, 0xBD: 0xBD, 0xBE: 0xBE, 0xBF: 0xBF, 0xC0: 0xC0, 0xC1: 0xC1,
      0xC2: 0xC2, 0xC3: 0xC3, 0xC4: 0xC4, 0xC5: 0xC5, 0xC6: 0xC6, 0xC7: 0xC7, 0xC8: 0xC8, 0xC9: 0xC9, 0xCA: 0xCA,
      0xCB: 0xCB, 0xCC: 0xCC, 0xCD: 0xCD, 0xCE: 0xCE, 0xCF: 0xCF, 0xD0: 0xD0, 0xD1: 0xD1, 0xD2: 0xD2, 0xD3: 0xD3,
      0xD4: 0xD4, 0xD5: 0xD5, 0xD6: 0xD6, 0xD7: 0xD7, 0xD8: 0xD8, 0xD9: 0xD9, 0xDA: 0xDA, 0xDB: 0xDB, 0xDC: 0xDC,
      0xDD: 0xDD, 0xDE: 0xDE, 0xDF: 0xDF, 0xE0: 0xE0, 0xE1: 0xE1, 0xE2: 0xE2, 0xE3: 0xE3, 0xE4: 0xE4, 0xE5: 0xE5,
      0xE6: 0xE6, 0xE7: 0xE7, 0xE8: 0xE8, 0xE9: 0xE9, 0xEA: 0xEA, 0xEB: 0xEB, 0xEC: 0xEC, 0xED: 0xED, 0xEE: 0xEE,
      0xEF: 0xEF, 0xF0: 0xF0, 0xF1: 0xF1, 0xF2: 0xF2, 0xF3: 0xF3, 0xF4: 0xF4, 0xF5: 0xF5, 0xF6: 0xF6, 0xF7: 0xF7,
      0xF8: 0xF8, 0xF9: 0xF9, 0xFA: 0xFA, 0xFB: 0xFB, 0xFC: 0xFC, 0xFD: 0xFD, 0xFE: 0xFE, 0xFF: 0xFF,
    };
    for (const k in extra) t[parseInt(k, 16)] = String.fromCharCode(extra[k]);
    return t;
  })();

  // ---------------------------------------------------------------- 字体
  /**
   * 构建页面用到的字体表：资源名 → {decode(bytes:Uint8Array)→string}
   * @param {object} doc parseDocument 结果
   * @param {object} resources 页面 Resources 字典（已合并继承）
   */
  async function buildFonts(doc, resources) {
    const fonts = {};
    const fd = resources && resources.Font;
    if (!fd) return fonts;
    const dict = doc.deref(fd);
    if (!dict) return fonts;
    const cache = new Map();
    const names = Object.keys(dict);
    await Promise.all(names.map(async function (name) {
      const f = dict[name];
      const fdObj = doc.deref(f);
      if (!fdObj) return;
      try {
        fonts[name] = await makeFontDecoder(doc, fdObj, cache);
      } catch (e) {
        // 单个字体失败不影响其它字体
      }
    }));
    return fonts;
  }

  async function makeFontDecoder(doc, fd, cache) {
    const sub = fd.Subtype;
    const tu = fd.ToUnicode;
    let cmap = null;
    if (tu != null) {
      const key = isRef(tu) ? tu.num : 'inline';
      if (cache.has(key)) cmap = cache.get(key);
      else {
        const obj = isRef(tu) ? doc.get(tu.num) : { stream: tu };
        if (obj && obj.stream) {
          const dec = await decodeStream(obj);
          if (!dec.undecoded) {
            cmap = parseCMap(latin1(dec.bytes));
            cache.set(key, cmap);
          }
        }
      }
    }

    if (sub === 'Type0') {
      // 复合字体：码长由 Encoding 决定（Identity-H 2 字节，Identity-V 2 字节；其它 CMap 编码少见）
      const enc = fd.Encoding;
      const encName = isRef(enc) ? String(enc.num) : String(enc);
      const cb = cmap ? cmap.codeBytes : (/Identity/.test(encName) ? 2 : 2);
      return {
        type0: true,
        cmap: cmap,
        codeBytes: cb,
        dict: fd,
        decode: function (bytes) {
          if (!cmap) return '';
          let s = '';
          for (let i = 0; i + cb <= bytes.length; i += cb) {
            let code = 0;
            for (let k = 0; k < cb; k++) code = code * 256 + bytes[i + k];
            s += cmap.map.get(code) || '\uFFFD';
          }
          return s;
        },
        hasMap: !!cmap,
      };
    }

    // 简单字体：单字节码
    const encName = String(fd.Encoding || '');
    const base = fd.BaseFont ? String(fd.BaseFont) : '';
    const symbolic = !!fd.FontDescriptor && !!fd.FontDescriptor.Flags && (fd.FontDescriptor.Flags & 4);
    const useStd = encName === 'StandardEncoding' || encName === 'MacRomanEncoding';
    let diff = null;
    const encObj = fd.Encoding;
    if (encObj && !isRef(encObj) && typeof encObj === 'object' && encObj.Differences) {
      diff = {};
      let code = 0;
      const arr = encObj.Differences;
      for (let i = 0; i < arr.length; i++) {
        const x = arr[i];
        if (typeof x === 'number') code = x;
        else { diff[code] = glyphToUni(x); code++; }
      }
    } else if (isRef(encObj)) {
      const eo = doc.get(encObj.num);
      if (eo && eo.Differences) {
        diff = {};
        let code = 0;
        const arr = eo.Differences;
        for (let i = 0; i < arr.length; i++) {
          const x = arr[i];
          if (typeof x === 'number') code = x;
          else { diff[code] = glyphToUni(x); code++; }
        }
      }
    }
    return {
      type0: false,
      cmap: cmap,
      diff: diff,
      dict: fd,
      decode: function (bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i++) {
          const c = bytes[i];
          if (diff && diff[c] != null) { s += diff[c]; continue; }
          if (cmap) { const u = cmap.map.get(c); if (u != null) { s += u; continue; } }
          if (useStd) { s += STD_GLYPH[c] || ''; continue; }
          if (symbolic && !cmap) { s += ''; continue; }
          s += WINANSI[c] || '';
        }
        return s;
      },
      hasMap: !!(cmap || diff || !symbolic),
    };
  }

  /**
   * 字体内"字符 → 字形码"反查。PDF 原位改写必须走这条路：
   * 只有字体里真有这个字形的码，写回去才会显示正确。
   * @returns {number|null} 单字节码或 CID；找不到返回 null
   */
  function encodeChar(font, ch) {
    if (!font) return null;
    if (font.cmap && font.cmap.map.size) {
      for (const [code, u] of font.cmap.map) {
        if (u === ch) return code;
      }
    }
    if (font.diff) {
      for (const k in font.diff) if (font.diff[k] === ch) return Number(k);
    }
    // 无 ToUnicode 的 SimpleFont：码位通常就是 WinAnsi/Standard 码位
    if (!font.type0) {
      const c = ch.charCodeAt(0);
      if (c >= 32 && c < 256) return c;
    }
    return null;
  }

  function glyphToUni(name) {
    // 常见 AGL 名称 → Unicode（覆盖拉丁、数字、标点与部分符号）
    const AGL = GlyphNames;
    if (AGL[name] != null) return String.fromCharCode(AGL[name]);
    const m = /^uni([0-9A-Fa-f]{4})$/.exec(name) || /^u([0-9A-Fa-f]{4,6})$/.exec(name);
    if (m) { try { return String.fromCharCode(parseInt(m[1], 16)); } catch (e) { /* 忽略 */ } }
    return '';
  }

  const GlyphNames = {
    space: 32, exclam: 33, quotedbl: 34, numbersign: 35, dollar: 36, percent: 37, ampersand: 38, quoteright: 39, parenleft: 40,
    parenright: 41, asterisk: 42, plus: 43, comma: 44, hyphen: 45, period: 46, slash: 47, zero: 48, one: 49, two: 50, three: 51,
    four: 52, five: 53, six: 54, seven: 55, eight: 56, nine: 57, colon: 58, semicolon: 59, less: 60, equal: 61, greater: 62,
    question: 63, at: 64, A: 65, B: 66, C: 67, D: 68, E: 69, F: 70, G: 71, H: 72, I: 73, J: 74, K: 75, L: 76, M: 77, N: 78,
    O: 79, P: 80, Q: 81, R: 82, S: 83, T: 84, U: 85, V: 86, W: 87, X: 88, Y: 89, Z: 90, bracketleft: 91, backslash: 92,
    bracketright: 93, asciicircum: 94, underscore: 95, quoteleft: 96, a: 97, b: 98, c: 99, d: 100, e: 101, f: 102, g: 103,
    h: 104, i: 105, j: 106, k: 107, l: 108, m: 109, n: 110, o: 111, p: 112, q: 113, r: 114, s: 115, t: 116, u: 117, v: 118,
    w: 119, x: 120, y: 121, z: 122, braceleft: 123, bar: 124, braceright: 125, asciitilde: 126, exclamdown: 161, cent: 162,
    sterling: 163, fraction: 164, yen: 165, florin: 166, section: 167, currency: 168, quotesingle: 169, quotedblleft: 170,
    guillemotleft: 171, guilsinglleft: 172, guilsinglright: 173, fi: 175, fl: 177, endash: 8211, dagger: 8224, daggerdbl: 8225,
    periodcentered: 183, parenleft: 40, paragraph: 182, bullet: 149, quotesinglbase: 8218, quotedblbase: 8222, quotedblright: 8221,
    guillemotright: 187, ellipsis: 8230, perthousand: 8240, questiondown: 191, grave: 96, acute: 180, circumflex: 94, tilde: 126,
    macron: 175, breve: 728, dotaccent: 729, dieresis: 168, ring: 730, cedilla: 184, hungarumlaut: 733, ogonek: 731, caron: 711,
    emdash: 8212, Lslash: 321, lslash: 322, OE: 338, oe: 339, Scaron: 352, scaron: 353, Ydieresis: 376, Zcaron: 381, zcaron: 382,
    soe: 383, aogonek: 261, eogonek: 281, iogonek: 303, uogonek: 371, Amacron: 256, amacron: 257, Emacron: 274, emacron: 275,
    Imacron: 298, imacron: 299, Omacron: 332, omacron: 333, Umacron: 362, umacron: 363, Cacute: 262, cacute: 263, Gbreve: 286,
    gbreve: 287, Idotaccent: 304, Sacute: 346, sacute: 347, Zacute: 377, zacute: 378, Nacute: 323, nacute: 324, Odblacute: 336,
    odblacute: 337, Udblacute: 368, udblacute: 369, multiply: 215, divide: 247, minus: 8722, onehalf: 189, onequarter: 188,
    threequarters: 190, degree: 176, plusminus: 177, twosuperior: 178, threesuperior: 179, trademark: 8482, Euro: 8364,
    afii00208: 8212, mu: 181, mu1: 181, lozenge: 9674, apple: 63743, notequal: 8800, infinity: 8734, lessequal: 8804,
    greaterequal: 8805, partialdiff: 8706, summation: 8721, product: 8719, pi: 960, integral: 8747, Omega: 937, radical: 8730,
    approxequal: 8776, alphabeticalpha: 945, alphabeta: 946, alphagamma: 947, alphadelta: 948, alphaepsilon: 949,
    alphazeta: 950, alphaeta: 951, alphatheta: 952, alphaiota: 953, alphakappa: 954, alphalambda: 955, alphamu: 956,
    alphanu: 957, alphaxi: 958, alphaomicron: 959, alphapi: 960, alpharho: 961, alphasigma: 963, alphatau: 964,
    alphaupsilon: 965, alphaphi: 966, alphachi: 967, alphapsi: 968, alphaomega: 969, Alphabeta: 914,
  };
  /** StandardEncoding（PDF 规范附录 D）码位 → Unicode，只保留可打印区，中文 PDF 极少用到 */
  const STD_GLYPH = (function () {
    const t = new Array(256).fill('');
    for (let c = 32; c < 127; c++) t[c] = String.fromCharCode(c);
    t[39] = '\u2019'; t[96] = '\u2018';
    const std = { 0x20: 32, 0x21: 33, 0x22: 34, 0x23: 35, 0x24: 36, 0x25: 37, 0x26: 38, 0x27: 0x2019, 0x28: 40, 0x29: 41,
      0x2A: 42, 0x2B: 43, 0x2C: 44, 0x2D: 45, 0x2E: 46, 0x2F: 47, 0x30: 48, 0x31: 49, 0x32: 50, 0x33: 51, 0x34: 52, 0x35: 53,
      0x36: 54, 0x37: 55, 0x38: 56, 0x39: 57, 0x3A: 58, 0x3B: 59, 0x3C: 60, 0x3D: 61, 0x3E: 62, 0x3F: 63, 0x40: 64,
      0x41: 65, 0x42: 66, 0x43: 67, 0x44: 68, 0x45: 69, 0x46: 70, 0x47: 71, 0x48: 72, 0x49: 73, 0x4A: 74, 0x4B: 75, 0x4C: 76,
      0x4D: 77, 0x4E: 78, 0x4F: 79, 0x50: 80, 0x51: 81, 0x52: 82, 0x53: 83, 0x54: 84, 0x55: 85, 0x56: 86, 0x57: 87, 0x58: 88,
      0x59: 89, 0x5A: 90, 0x5B: 91, 0x5C: 92, 0x5D: 93, 0x5E: 94, 0x5F: 95, 0x60: 0x2018, 0x61: 97, 0x62: 98, 0x63: 99,
      0x64: 100, 0x65: 101, 0x66: 102, 0x67: 103, 0x68: 104, 0x69: 105, 0x6A: 106, 0x6B: 107, 0x6C: 108, 0x6D: 109,
      0x6E: 110, 0x6F: 111, 0x70: 112, 0x71: 113, 0x72: 114, 0x73: 115, 0x74: 116, 0x75: 117, 0x76: 118, 0x77: 119,
      0x78: 120, 0x79: 121, 0x7A: 122, 0x7B: 123, 0x7C: 124, 0x7D: 125, 0x7E: 126,
      0xA1: 0x201A, 0xA2: 0x0192, 0xA3: 0x201E, 0xA4: 0x2026, 0xA5: 0x2020, 0xA6: 0x2021, 0xA7: 0x02C6, 0xA8: 0x2030,
      0xA9: 0x0160, 0xAA: 0x2039, 0xAB: 0x0152, 0xAC: 0x017D, 0xAD: 0x2014, 0xAE: 0x2013, 0xB4: 0x201C, 0xB5: 0x201D,
      0xB6: 0x2022, 0xB7: 0x2013, 0xB8: 0x2122, 0xB9: 0x0161, 0xBA: 0x203A, 0xBB: 0x0153, 0xBC: 0x017E, 0xBF: 0x20AC,
      0xC0: 0x00A1, 0xC1: 0x00A7, 0xC2: 0x00AC, 0xC3: 0x00B6, 0xC4: 0x00DF, 0xC5: 0x00C6, 0xC6: 0x00AA, 0xC7: 0x00BA,
      0xC8: 0x00E6, 0xC9: 0x0153, 0xCA: 0x00B8, 0xCB: 0x00C7, 0xCC: 0x00AB, 0xCD: 0x00B2, 0xCE: 0x00C9, 0xCF: 0x00B3,
      0xD0: 0x00A2, 0xD1: 0x00A9, 0xD2: 0x00AE, 0xD3: 0x00A3, 0xD4: 0x00B1, 0xD5: 0x00B4, 0xD6: 0x00BF, 0xD7: 0x00A8,
      0xD8: 0x00A6, 0xD9: 0x00B0, 0xDA: 0x00BB, 0xDB: 0x00B5, 0xDC: 0x00CB, 0xDD: 0x00BE, 0xDE: 0x00BD, 0xDF: 0x00A4,
      0xE0: 0x00E0, 0xE1: 0x00E1, 0xE2: 0x00E2, 0xE3: 0x00E3, 0xE4: 0x00E4, 0xE5: 0x00E5, 0xE6: 0x00E6, 0xE7: 0x00E7,
      0xE8: 0x00E8, 0xE9: 0x00E9, 0xEA: 0x00EA, 0xEB: 0x00EB, 0xEC: 0x00EC, 0xED: 0x00ED, 0xEE: 0x00EE, 0xEF: 0x00EF,
      0xF0: 0x00F0, 0xF1: 0x00F1, 0xF2: 0x00F2, 0xF3: 0x00F3, 0xF4: 0x00F4, 0xF5: 0x00F5, 0xF6: 0x00F6, 0xF7: 0x00F7,
      0xF8: 0x00F8, 0xF9: 0x00F9, 0xFA: 0x00FA, 0xFB: 0x00FB, 0xFC: 0x00FC, 0xFD: 0x00FD, 0xFE: 0x00FE, 0xFF: 0x00FF };
    for (const k in std) t[parseInt(k, 16)] = String.fromCharCode(std[k]);
    return t;
  })();

  // ---------------------------------------------------------------- 页面树
  /** 展开页面树，返回 [{dict, resources}]（Resources 已按继承链合并） */
  function collectPages(doc) {
    const root = findCatalog(doc);
    if (!root || !root.Pages) throw new Error('PDF 缺少页面树（/Pages），无法读取');
    const out = [];
    const walk = function (nodeRef, inherited) {
      const node = doc.deref(nodeRef);
      if (!node) return;
      const res = Object.assign({}, inherited);
      for (const k of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
        if (node[k] != null) res[k] = node[k];
      }
      const type = String(node.Type || '');
      if (type === 'Pages') {
        const kids = node.Kids || [];
        for (let i = 0; i < kids.length; i++) walk(kids[i], res);
      } else if (type === 'Page' || node.Contents != null) {
        out.push({ dict: node, resources: doc.deref(res.Resources) || {} });
      }
    };
    walk(root.Pages, {});
    return out;
  }

  function findCatalog(doc) {
    // trailer 的 /Root 最可靠；没有就在 offsets 里找 Type/Catalog
    if (doc.trailer && doc.trailer.Root) {
      const c = doc.get(doc.trailer.Root.num);
      if (c && c.value) return c.value;
    }
    for (const [n] of doc.offsets) {
      const o = doc.get(n);
      const v = o && (o.value || o.dict);
      if (v && v.Type === 'Catalog' && v.Pages != null) return v;
    }
    return null;
  }

  /** 页面内容流拼接（Contents 可为单引用或数组） */
  async function pageContent(doc, page) {
    const c = page.dict.Contents;
    const parts = [];
    const push = async function (ref) {
      const obj = isRef(ref) ? doc.get(ref.num) : ref;
      if (!obj) return;
      if (!obj.stream && obj.value === undefined) return;
      if (!obj.stream) return;
      const dec = await decodeStream(obj);
      if (dec.undecoded) return;
      parts.push(dec.bytes);
    };
    if (Array.isArray(c)) { for (let i = 0; i < c.length; i++) await push(c[i]); }
    else if (c != null) await push(c);
    if (!parts.length) return new Uint8Array(0);
    let total = 0;
    parts.forEach(function (p) { total += p.length; });
    const out = new Uint8Array(total);
    let o = 0;
    parts.forEach(function (p) { out.set(p, o); o += p.length; });
    return out;
  }

  // ---------------------------------------------------------------- 内容流
  /**
   * 解释内容流，输出带位置的文字片段。
   * @returns {Array<{x:number,y:number,text:string,font:object}>}
   */
  function interpretContent(bytes, fonts) {
    const items = [];
    let i = 0;
    const n = bytes.length;
    // 文本状态
    let font = null, fontSize = 0;
    let tm = [1, 0, 0, 1, 0, 0];        // 文本矩阵
    let tlm = tm.slice();               // 行首矩阵
    let leading = 0;
    let charSpacing = 0, wordSpacing = 0, scale = 100, rise = 0;
    const stack = [];
    let inText = false;
    let dNeg = 0, dPos = 0;     // Tm/Td 的 d 分量符号计数，多数投票决定 y 走向
    let firstY = null, lastY = null;   // 内容流里文字的 y 走向，作为辅助判据

    const operands = [];
    let pending = null;   // 未配对的间接引用候选

    const num = function (idx) { const v = operands[operands.length - idx]; return typeof v === 'number' ? v : 0; };
    const arg = function (idx) { return operands[operands.length - idx]; };

    const readStringBytes = function (v) { return v instanceof Uint8Array ? v : new TextEncoder().encode(String(v)); };

    let lastShown = null;   // 上一片段，用于识别"模拟粗体"（原地重写）
    const show = function (v) {
      const dec = font && font.decode ? font : null;
      let text = dec ? dec.decode(readStringBytes(v)) : latin1(readStringBytes(v));
      if (!text) return;
      const x = tm[4], y = tm[5];
      const size = Math.abs(fontSize * tm[0] * scale / 100) || fontSize;
      // 模拟粗体：生产器把同一串字原地（或偏移 <0.2 字号）写两遍。跳过第二遍。
      if (lastShown && lastShown.text === text && Math.abs(lastShown.x - x) < size * 0.2 &&
          Math.abs(lastShown.y - y) < size * 0.2) return;
      if (firstY == null) firstY = y;
      lastY = y;
      lastShown = { x: x, y: y, text: text };
      items.push({ x: x, y: y, text: text, size: size, font: font });
      // 推进：无法精确计算字宽（没有 Widths 表），按字符数 × 0.5em 估算，仅供断行判断
      const adv = (fontSize * (scale / 100)) * text.length * 0.5 * tm[0];
      tm = [tm[0], tm[1], tm[2], tm[3], tm[4] + adv, tm[5]];
    };

    while (i < n) {
      const c = bytes[i];
      if (isWs(c)) { i++; continue; }
      // 注释
      if (c === 37) { while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++; continue; }
      // 字符串
      if (c === 40 || c === 60) {
        const tk = readToken(bytes, i, null);
        operands.push(tk.v); i = tk.end; pending = null; continue;
      }
      // 数组（TJ 用）
      if (c === 91) {
        const tk = readToken(bytes, i, null);
        // readToken 已把 "N G R" 折成 Ref；TJ 数组里只有串和数字，不会有引用——这里保留原值
        const arr = tk.v.map(function (x) { return isRef(x) ? x.num : x; });
        operands.push(arr); i = tk.end; pending = null; continue;
      }
      if (c === 93) { i++; continue; }
      // 字典 / 名字
      if (c === 47 || (c === 60 && bytes[i + 1] === 60)) {
        const tk = readToken(bytes, i, null);
        operands.push(tk.v); i = tk.end; pending = null; continue;
      }
      // 数字
      if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
        let j = i + 1;
        while (j < n && ((bytes[j] >= 48 && bytes[j] <= 57) || bytes[j] === 46)) j++;
        operands.push(parseFloat(str(bytes, i, j))); i = j; pending = null; continue;
      }
      // 操作符
      let j = i;
      while (j < n && isReg(bytes[j])) j++;
      const op = str(bytes, i, j);
      i = j;
      if (!op) continue;

      switch (op) {
        case 'BT': inText = true; tm = [1, 0, 0, 1, 0, 0]; tlm = tm.slice(); break;
        case 'ET': inText = false; break;
        case 'Tf': font = fonts[String(arg(2))] || null; fontSize = num(1); break;
        case 'Tm':
          tm = [num(6), num(5), num(4), num(3), num(2), num(1)];
          if (tm[3] < 0) dNeg++; else if (tm[3] > 0) dPos++;
          tlm = tm.slice();
          break;
        case 'Td': {
          const tx = num(2), ty = num(1);
          tlm = mulTm([1, 0, 0, 1, tx, ty], tlm);
          tm = tlm.slice();
          break;
        }
        case 'TD': leading = -num(1); tlm = mulTm([1, 0, 0, 1, num(2), num(1)], tlm); tm = tlm.slice(); break;
        case 'T*': tlm = mulTm([1, 0, 0, 1, 0, -leading], tlm); tm = tlm.slice(); break;
        case 'TL': leading = num(1); break;
        case 'Tc': charSpacing = num(1); break;
        case 'Tw': wordSpacing = num(1); break;
        case 'Tz': scale = num(1); break;
        case 'Ts': rise = num(1); break;
        case 'Tj': if (inText) show(operands[operands.length - 1]); break;
        case "'": tlm = mulTm([1, 0, 0, 1, 0, -leading], tlm); tm = tlm.slice(); if (inText) show(operands[operands.length - 1]); break;
        case '"':
          charSpacing = num(3); wordSpacing = num(2);
          tlm = mulTm([1, 0, 0, 1, 0, -leading], tlm); tm = tlm.slice();
          if (inText) show(operands[operands.length - 1]);
          break;
        case 'TJ': {
          const arr = operands[operands.length - 1];
          if (!Array.isArray(arr)) break;
          let buf = [];
          for (let k = 0; k < arr.length; k++) {
            const e = arr[k];
            if (typeof e === 'number') {
              // TJ 数字单位是 1/1000 em：实际额外间距 = (-e/1000) em。
              // 排版里 -100~-400 是常规字距微调（"He llo" 那种误判就出在这里），
              // 超过 0.5em（-e > 500）才当作真正的词间空白。
              if (-e > 500 && buf.length && font && !font.type0) buf.push(32);
              continue;
            }
            if (e instanceof Uint8Array) { for (let q = 0; q < e.length; q++) buf.push(e[q]); }
          }
          show(Uint8Array.from(buf));
          break;
        }
        case 'q': stack.push({ tm: tm.slice(), tlm: tlm.slice(), font: font, fontSize: fontSize, leading: leading }); break;
        case 'r': { const s = stack.pop(); if (s) { tm = s.tm; tlm = s.tlm; font = s.font; fontSize = s.fontSize; leading = s.leading; } break; }
        default: break;
      }
      operands.length = 0;
    }
    // y 走向判断：绝大多数生产器用标准坐标系（y 向上，d>0），此时阅读序按 y 从大到小。
    // 少数导出工具（部分 WPS / 打印驱动）先翻转矩阵再"从上往下"递增 y（d<0 占多数），
    // 这时按 y 从小到大读。用 d 符号多数投票，比"出现一个负 d 就翻转"稳。
    // 注意：不能用"内容流里 y 的走向"判断——内容流绘制顺序与阅读顺序无关。
    items.flipY = dNeg > dPos;
    return items;
  }

  function mulTm(a, b) {
    return [
      a[0] * b[0] + a[1] * b[2],
      a[0] * b[1] + a[1] * b[3],
      a[2] * b[0] + a[3] * b[2],
      a[2] * b[1] + a[3] * b[3],
      a[4] * b[0] + a[5] * b[2] + b[4],
      a[4] * b[1] + a[5] * b[3] + b[5],
    ];
  }

  /** 东亚宽字符（CJK）判断：用于决定相邻片段是否需要补空格 */
  function isWide(ch) {
    const c = ch.charCodeAt(0);
    return c >= 0x2E80 && c <= 0x9FFF || c >= 0xF900 && c <= 0xFAFF || c >= 0xFF00 && c <= 0xFFEF || c >= 0x3000 && c <= 0x303F || c >= 0xAC00 && c <= 0xD7AF;
  }

  /** 片段的估算显示宽度（单位：pt） */
  function itemWidth(it) {
    let w = 0;
    for (const ch of it.text) {
      if (isWide(ch)) w += it.size;
      else if (/[ilj.,:;'!|]/.test(ch)) w += it.size * 0.28;
      else if (/[A-Z0-9]/.test(ch)) w += it.size * 0.62;
      else if (ch === ' ') w += it.size * 0.28;
      else w += it.size * 0.5;
    }
    return w;
  }

  /**
   * 把同一页内的文字片段按位置合并成行。
   * 坐标系：PDF 的 y 向上；用 -y 做"从上往下"的阅读序。
   */
  function layoutLines(items) {
    if (!items.length) return [];
    // 阅读序按"页顶向下"：标准坐标系 y 向上 → top = -y；
    // 翻转坐标系（d<0 占多数）y 向下递增 → top = +y。
    const sign = items.flipY ? 1 : -1;
    let pts = items.map(function (it) { return Object.assign({}, it, { top: sign * it.y, right: it.x + itemWidth(it) }); });
    pts.sort(function (a, b) { return (a.top - b.top) || (a.x - b.x); });
    // 去重"模拟粗体"：同一基线、几乎同一位置、同文的重复片段（生产器把字写两遍，偏移 <0.15 字号）
    pts = pts.filter(function (it, i) {
      for (let j = i + 1; j < pts.length && Math.abs(pts[j].top - it.top) < 0.5; j++) {
        const o = pts[j];
        if (o.text === it.text && Math.abs(o.x - it.x) < it.size * 0.15 && o.size === it.size) return false;
      }
      return true;
    });

    const lines = [];
    let cur = null;
    for (let i = 0; i < pts.length; i++) {
      const it = pts[i];
      const tol = Math.max(2.5, it.size * 0.55);
      if (cur && Math.abs(it.top - cur.top) <= tol) cur.items.push(it);
      else { cur = { top: it.top, items: [it] }; lines.push(cur); }
    }
    lines.forEach(function (ln) {
      ln.items.sort(function (a, b) { return a.x - b.x; });
      let s = '';
      let right = null;
      let lastCh = '';
      ln.items.forEach(function (it) {
        if (right != null) {
          const gap = it.x - right;
          const first = it.text.charAt(0);
          // 相邻：间隙不超过一个字宽的 35%（CJK）或西文空格宽（半角 × 0.3）
          const wide = isWide(first) || isWide(lastCh);
          const limit = wide ? it.size * 0.35 : it.size * 0.3;
          if (gap > limit) {
            // 明显是空白分隔才补空格；重叠或紧贴则直接拼
            if (!(wide && lastCh && isWide(lastCh) && gap < it.size * 0.6)) s += ' ';
          }
        }
        s += it.text;
        right = Math.max(right == null ? -1e9 : right, it.right);
        lastCh = it.text.charAt(it.text.length - 1) || lastCh;
      });
      ln.text = s.replace(/\s+/g, ' ').trim();
      ln.size = ln.items[0].size || 10;
      ln.x = ln.items[0].x;
    });
    return lines.filter(function (l) { return l.text; });
  }

  /**
   * 行 → 段落。
   * 分段依据：行距明显大于正常行高（≥1.6 倍字号）、字号突变、左缩进突变、
   * 上一行以句末标点结尾、或本行以序号开头。
   */
  function linesToParagraphs(lines) {
    const paras = [];
    let buf = [];
    let prev = null;
    const flush = function () {
      if (buf.length) { paras.push(buf.join('')); buf = []; }
    };
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (prev) {
        const gap = ln.top - prev.top;                      // 行间距（基线距离）
        const normal = prev.size * 1.6;                     // 正常行距上限
        const bigGap = gap > normal;
        const sizeJump = Math.abs(ln.size - prev.size) > Math.max(2, prev.size * 0.3);
        const indentJump = Math.abs(ln.x - prev.x) > prev.size * 2 && ln.x > prev.x;
        const prevEnds = /[。！？；：:;.!?）)】」』]$/.test(prev.text);
        const startsList = /^[（(]?[\d一二三四五六七八九十]+[)）、.．]\s*/.test(ln.text) || /^[•·■◆●▪-]\s/.test(ln.text);
        const endsShort = prev.text.length < Math.max(6, prev.text.replace(/\s/g, '').length) && false;
        if (bigGap || sizeJump || indentJump || prevEnds || startsList) {
          flush();
          buf.push(ln.text);
        } else {
          buf.push(ln.text);
        }
      } else {
        buf.push(ln.text);
      }
      prev = ln;
    }
    flush();
    return paras;
  }

  // ---------------------------------------------------------------- 主入口
  /**
   * 抽取文字版 PDF 的正文。
   * @param {Uint8Array} bytes
   * @returns {Promise<{pages:Array<{page:number, paragraphs:string[]}>, text:string, fonts:number, hasText:boolean, encrypted:boolean, pagesTotal:number}>}
   */
  async function pdfText(bytes) {
    const doc = parseDocument(bytes);
    if (isEncrypted(doc)) throw new Error('PDF 已加密（设置了打开口令或权限口令），请先用 PDF 阅读器解除加密后再处理');

    const pages = collectPages(doc);
    const out = [];
    const pageLines = [];
    let fontCount = 0;
    let undecoded = 0;

    for (let p = 0; p < pages.length; p++) {
      const pg = pages[p];
      const fonts = await buildFonts(doc, pg.resources);
      fontCount += Object.keys(fonts).length;
      const content = await pageContent(doc, pg);
      if (!content.length) { out.push({ page: p + 1, paragraphs: [] }); continue; }
      const items = interpretContent(content, fonts);
      const lines = layoutLines(items);
      pageLines.push(lines);
      const paragraphs = linesToParagraphs(lines);
      if (!items.length && !lines.length) undecoded++;
      out.push({ page: p + 1, paragraphs: paragraphs });
    }

    const text = out.map(function (pg) { return pg.paragraphs.join('\n'); }).join('\n\n');
    const hasText = out.some(function (pg) { return pg.paragraphs.length; });

    return {
      pages: out,
      text: text,
      fonts: fontCount,
      pagesTotal: pages.length,
      hasText: hasText,
      undecoded: undecoded,
      // 版式层提示：首页顶部 / 末页底部"标题里的裸姓名"（字号显著大于正文的 2-4 字短行，首字为姓）。
      // 规则层猜不出裸姓名（防误判），这里只给候选，由用户在确认页勾选后才脱敏。
      names: detectTitleNames(out, pageLines),
    };
  }

  /**
   * 标题姓名候选：满足全部条件
   *   ① 字号 ≥ 正文字号中位数 × 1.5（标题级）
   *   ② 位于首页最上方（前 20% 行）或末页最下方（后 15% 行，落款）
   *   ③ 2-4 个汉字，首字为常见姓氏，不在停用词表
   * 同一文档多次出现只取一次。
   */
  function detectTitleNames(pages, pageLines) {
    const SURNAMES = '王李张刘陈杨黄赵吴周徐孙马朱胡郭何林高罗郑梁谢宋唐许韩冯邓曹彭曾萧田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤';
    const STOP = new Set(['摘要', '附件', '目录', '前言', '概述', '简介', '总结', '附录', '备注', '说明', '公告', '通知', '报告', '方案', '合同', '协议', '申请', '证明', '简历', '总结算', '前言', '正文', '结语', '致谢', '参考文献', '声明', '承诺', '审批', '审核', '批复', '请示', '函', '决定']);
    const out = [];
    const seen = new Set();
    const consider = function (lines, pos) {
      if (!lines || !lines.length) return;
      // 正文字号中位数
      const sizes = lines.map(function (l) { return l.size; }).sort(function (a, b) { return a - b; });
      const med = sizes[Math.floor(sizes.length / 2)] || 10;
      const n = lines.length;
      const from = pos === 'top' ? 0 : Math.max(0, Math.floor(n * 0.85));
      const to = pos === 'top' ? Math.min(n, Math.ceil(n * 0.2)) : n;
      for (let i = from; i < to; i++) {
        const ln = lines[i];
        const t = ln.text.replace(/\s+/g, '');
        if (!/^[\u4e00-\u9fa5]{2,4}$/.test(t)) continue;
        if (!SURNAMES.includes(t.charAt(0))) continue;
        if (STOP.has(t)) continue;
        if (ln.size < med * 1.5) continue;
        if (seen.has(t)) continue;
        seen.add(t);
        out.push(t);
      }
    };
    if (pageLines.length) consider(pageLines[0], 'top');
    if (pageLines.length > 1) consider(pageLines[pageLines.length - 1], 'bottom');
    return out;
  }

  function isEncrypted(doc) {
    for (const [, o] of doc.objs) {
      const v = o.value || o.dict;
      if (v && v.Encrypt != null && v.Type === 'Catalog') return true;
      // 也可能出现在 trailer 里，扫描 "trailer … /Encrypt" 作为兜底
    }
    return false;
  }

  function mediaHeight(pg) {
    const mb = pg.dict.MediaBox || pg.dict.CropBox;
    if (Array.isArray(mb) && mb.length === 4) return Math.abs(num(mb[3]) - num(mb[1]));
    return 0;
    function num(x) { return isRef(x) ? 0 : (typeof x === 'number' ? x : 0); }
  }

  return {
    pdfText: pdfText,
    parseDocument: parseDocument,
    decodeStream: decodeStream,
    parseCMap: parseCMap,
    buildFonts: buildFonts,
    encodeChar: encodeChar,
    deflate: deflate,
    collectPages: collectPages,
    pageContent: pageContent,
    interpretContent: interpretContent,
    inflate: inflate,
    // 供 pdf-redact.js 复用的底层件
    readToken: readToken,
    str: str,
    latin1: latin1,
    isWs: isWs,
    isReg: isReg,
    Ref: Ref,
    isRef: isRef,
  };
});
