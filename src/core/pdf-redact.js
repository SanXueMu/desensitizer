/**
 * pdf-redact.js —— PDF 原位脱敏（v3.7）
 *
 * 与 pdf.js 的区别：
 *   pdf.js     只读解析，抽出正文（供识别 / 转 docx）
 *   pdf-redact 原位改写：只替换内容流里"文字操作符的字符串"，其余字节一律原样保留，
 *              所以排版、字体、图片、矢量图、签名、书签、表单全部不动，产物仍是 PDF。
 *
 * 能原位改写的条件（技术硬约束，不是实现偷懒）：
 *   PDF 的文字按"字体子集里的 glyph 编号"存储。要写回某个字符，该字体里必须真有这个字形。
 *   - 数字 / 字母 / 常见符号（0-9 A-Z a-z * @ . - 等）：PDF 生成器几乎总会带上，
 *     所以手机号、身份证、银行卡、邮箱、IP、车牌、护照都能改成掩码（138****5678），
 *     长度可保持完全一致 → 排版不动。
 *   - 中文：字体子集通常只含本文用到的字。要把「张三」换成「客户A」，字体里没有
 *     「客」「户」「A」的字形，写回去必然错字/空白。
 *     所以中文姓名**不做原位替换**，保持原文，由调用方在审计报告里列为"需人工处理"。
 *
 * 长度策略：
 *   掩码替换优先做"等长替换"（13812345678 → 138****5678，都是 11 个字符），
 *   这样字宽、字距、行内位置完全不变。若掩码结果长度不同，则退化为
 *   "用等长掩码"（星号补齐/截断），并在报告里注明。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? { pdf: require('./pdf.js'), cover: require('./pdf-cover.js') }
      : { pdf: (root.DZ = root.DZ || {}), cover: root.DZ }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const pdfMod = deps.pdf;
  const coverMod = deps.cover;
  const str = pdfMod.str;
  const isWs = pdfMod.isWs;
  const isReg = pdfMod.isReg;
  const latin1 = pdfMod.latin1;

  // ---------------------------------------------------------------- 内容流改写
  /**
   * 遍历内容流 token，对每个"文字操作符的字符串操作数"调用 translate，
   * 返回改写后的内容流字节。
   *
   * 只改这些操作符的操作数：Tj / ' / " / TJ
   * 其余字节（包括空白、注释、数字、操作符本身）原样保留 —— 这是排版不被破坏的关键。
   *
   * @param {Uint8Array} bytes 原始内容流（已解压）
   * @param {object} ctx {fonts, translate(text, font) → string|null}
   * @returns {{bytes:Uint8Array, replaced:number, skipped:Array<{text:string,reason:string}>}}
   */
  function rewriteContent(bytes, ctx) {
    const fonts = ctx.fonts || {};
    const translate = ctx.translate;
    const onReplaced = ctx.onReplaced || null;
    const out = [];              // 输出片段（Uint8Array 或 string 字节）
    const pending = [];          // 当前操作数栈（只关心字符串/数组）
    let font = null;
    let i = 0;
    const n = bytes.length;
    let replaced = 0;
    const skipped = [];

    const enc = function (s) {
      // 内容流里的字符串按 latin1 字节序列输出（PDF 规范：字面串是字节序列）
      const a = new Uint8Array(s.length);
      for (let k = 0; k < s.length; k++) a[k] = s.charCodeAt(k) & 0xff;
      return a;
    };

    // 把一段"原始字节"推入输出
    let rawStart = 0;
    const flushRaw = function (upto) {
      if (upto > rawStart) out.push(bytes.subarray(rawStart, upto));
    };

    while (i < n) {
      const c = bytes[i];
      if (isWs(c)) { i++; continue; }
      if (c === 37) {                       // 注释 # 到行尾
        while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++;
        continue;
      }
      // 字符串（字面串 / 十六进制串）
      if (c === 40 || c === 60) {
        const start = i;
        const tk = pdfMod.readToken(bytes, i, null);
        i = tk.end;
        if (tk.t === 'str') { pending.push({ kind: 'str', raw: bytes.subarray(start, i), value: tk.v, textStart: start }); }
        else pending.push({ kind: 'other', raw: bytes.subarray(start, i) });
        continue;
      }
      // 数组（TJ 的操作数）
      if (c === 91) {
        const start = i;
        const items = [];
        i++;
        for (;;) {
          while (i < n && isWs(bytes[i])) i++;
          if (i >= n) break;
          if (bytes[i] === 93) { i++; break; }
          const s2 = i;
          const tk = pdfMod.readToken(bytes, i, null);
          if (!tk) break;
          i = tk.end;
          items.push({ start: s2, end: i, tk: tk, raw: bytes.subarray(s2, i) });
        }
        pending.push({ kind: 'arr', items: items, raw: bytes.subarray(start, i) });
        continue;
      }
      if (c === 93) { i++; continue; }
      // 名字
      if (c === 47) {
        const start = i;
        i++;
        while (i < n && isReg(bytes[i])) i++;
        pending.push({ kind: 'name', raw: bytes.subarray(start, i), value: str(bytes, start + 1, i) });
        continue;
      }
      // 数字
      if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
        const start = i;
        i++;
        while (i < n && ((bytes[i] >= 48 && bytes[i] <= 57) || bytes[i] === 46)) i++;
        pending.push({ kind: 'num', raw: bytes.subarray(start, i), value: parseFloat(str(bytes, start, i)) });
        continue;
      }
      // 字典（内联图像里可能出现，整体跳过）
      if (c === 60 && bytes[i + 1] === 60) {
        const tk = pdfMod.readToken(bytes, i, null);
        if (tk) { pending.push({ kind: 'other', raw: bytes.subarray(i, tk.end) }); i = tk.end; continue; }
      }
      // 操作符
      const opStart = i;
      while (i < n && isReg(bytes[i])) i++;
      if (i === opStart) { i++; continue; }
      const op = str(bytes, opStart, i);

      if (op === 'Tf') {
        // 操作数：name(font) size
        let fname = null;
        for (let k = pending.length - 1; k >= 0; k--) {
          if (pending[k].kind === 'name') { fname = pending[k].value; break; }
        }
        font = fname && fonts[fname] ? fonts[fname] : null;
        pending.length = 0;
        continue;
      }

      if (op === 'Tj' || op === "'" || op === '"') {
        // 最后一个操作数是字符串
        let si = -1;
        for (let k = pending.length - 1; k >= 0; k--) if (pending[k].kind === 'str') { si = k; break; }
        if (si >= 0) {
          const item = pending[si];
          const text = font && font.decode ? font.decode(item.value) : latin1(item.value);
          const next = translate ? translate(text, font) : null;
          if (next != null && next !== text) {
            const encBytes = encodeWithFont(font, next);
            if (encBytes) {
              flushRaw(item.textStart);
              out.push(encBytes.bytes);
              // 关键：rawStart 必须落在"字符串结束位置"，不能落在 i（i 已越过 Tj/' /
              // 否则操作符本身会被丢掉，产物内容流缺 Tj，文字整页消失。
              rawStart = item.textStart + item.raw.length;
              replaced += 1;
              if (onReplaced) onReplaced(text, next);
            } else {
              skipped.push({ text: text, reason: '字体里没有替换所需的字形' });
            }
          }
        }
        pending.length = 0;
        continue;
      }

      if (op === 'TJ') {
        const arr = pending.length ? pending[pending.length - 1] : null;
        if (arr && arr.kind === 'arr') {
          // 把数组里的所有字符串拼成一段文本，整体翻译后若长度与"字符数"一致则逐项替换
          const strItems = arr.items.filter(function (x) { return x.tk.t === 'str'; });
          if (strItems.length) {
            let all = '';
            const slots = [];
            for (const it of strItems) {
              const t = font && font.decode ? font.decode(it.tk.v) : latin1(it.tk.v);
              slots.push({ item: it, text: t });
              all += t;
            }
            const next = translate ? translate(all, font) : null;
            if (next != null && next !== all) {
              const parts = splitByLengths(next, slots.map(function (s) { return s.text.length; }));
              if (parts) {
                // 逐项重写（位置用原文的，保证 TJ 里的位移数字完全不动）
                let ok = true;
                const pieces = [];
                for (let k = 0; k < slots.length; k++) {
                  const eb = encodeWithFont(font, parts[k]);
                  if (!eb) { ok = false; break; }
                  pieces.push({ start: slots[k].item.start, end: slots[k].item.end, bytes: eb.bytes });
                }
                if (ok) {
                  // 重建数组：字符项被替换，其余原样
                  flushRaw(arr.items[0].start);
                  for (const it of arr.items) {
                    const p = pieces.filter(function (x) { return x.start === it.start; })[0];
                    if (p) out.push(p.bytes); else out.push(it.raw);
                  }
                  rawStart = arr.items[arr.items.length - 1].end;
                  replaced += 1;
                  if (onReplaced) onReplaced(all, next);
                } else {
                  skipped.push({ text: all, reason: '字体里没有替换所需的字形' });
                }
              } else {
                skipped.push({ text: all, reason: '替换前后字符数不同，无法保持排版' });
              }
            }
          }
        }
        pending.length = 0;
        continue;
      }

      // 其它操作符：清空操作数栈
      pending.length = 0;
    }
    flushRaw(n);

    // 合并输出
    let total = 0;
    out.forEach(function (x) { total += x.length; });
    const res = new Uint8Array(total);
    let o = 0;
    out.forEach(function (x) { res.set(x, o); o += x.length; });
    return { bytes: res, replaced: replaced, skipped: skipped };
  }

  /** 把替换文本按原各段长度切分（长度必须严格一致，否则返回 null） */
  function splitByLengths(s, lens) {
    const total = lens.reduce(function (a, b) { return a + b; }, 0);
    if (s.length !== total) return null;
    const out = [];
    let at = 0;
    for (const L of lens) { out.push(s.slice(at, at + L)); at += L; }
    return out;
  }

  /**
   * 用字体把字符串编码回 glyph 码。
   * 任一字符找不到字形就整段失败（返回 null）——宁可不错字，也不写半对半错的内容。
   * @returns {{bytes:Uint8Array}|null}
   */
  function encodeWithFont(font, s) {
    if (!font) return null;
    const codes = [];
    for (const ch of s) {
      const code = pdfMod.encodeChar(font, ch);
      if (code == null) return null;
      codes.push(code);
    }
    const cb = font.type0 ? (font.codeBytes || 2) : 1;
    const out = new Uint8Array(codes.length * cb);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (cb === 1) out[i] = c & 0xff;
      else { out[i * 2] = (c >> 8) & 0xff; out[i * 2 + 1] = c & 0xff; }
    }
    // 十六进制串写回，最稳（不涉及转义）
    return { bytes: hexString(out) };
  }

  /** 字节 → 内容流里的十六进制串字面量 <AABB> */
  function hexString(bytes) {
    let s = '<';
    for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    s += '>';
    const a = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
    return a;
  }

  // ---------------------------------------------------------------- 文件重建
  /**
   * 原位改写整个 PDF：只替换内容流，其它对象字节原样复制。
   *
   * 实现方式：用原文件的字节做"补丁"——收集需要改写的对象号，
   * 重建时把这些对象替换为新内容，其它对象的原始字节区间直接拷贝。
   * 这样未改动的对象（字体、图片、矢量图、书签、表单）零风险。
   *
   * @param {Uint8Array} bytes 原 PDF
   * @param {(text:string, font:object, pageNo:number) => (string|null)} translate
   * @returns {Promise<{bytes:Uint8Array, replaced:number, pages:number, skipped:Array, changedObjects:number}>}
   */
  async function redactPdf(bytes, translate, opts) {
    opts = opts || {};
    // coverRanges: (pageNo, pageText) → Array<{start,end,type}>
    // 返回非空时，这些区间会被**遮盖**（画黑块 + 删原文），而不是掩码替换。
    const coverRanges = opts.coverRanges || null;
    const doc = pdfMod.parseDocument(bytes);
    if (doc.encrypt) throw new Error('PDF 已加密，无法原位改写。请先用 PDF 阅读器解除加密后再处理');

    const pages = pdfMod.collectPages(doc);
    if (!pages.length) throw new Error('PDF 里没有页面，无法处理');

    // 对象号 → 新字节（只放要改的对象）
    const patches = new Map();
    let totalReplaced = 0;
    let totalCovered = 0;
    const coveredDetails = [];
    const allSkipped = [];
    let undecodable = 0;

    for (let p = 0; p < pages.length; p++) {
      const pg = pages[p];
      const fonts = await pdfMod.buildFonts(doc, pg.resources);
      const c = pg.dict.Contents;
      const refs = Array.isArray(c) ? c : (c ? [c] : []);
      for (const ref of refs) {
        if (!ref || !ref.__ref) continue;
        const num = ref.num;
        if (patches.has(num)) continue;
        const obj = doc.get(num);
        if (!obj || !obj.stream) continue;
        const dec = await pdfMod.decodeStream(obj);
        if (dec.undecoded) { undecodable += 1; continue; }
        // ① 先用掩码替换（数字/字母类，最干净）
        const res = rewriteContent(dec.bytes, {
          fonts: fonts,
          translate: function (text, font) { return translate(text, font, p + 1); },
          onReplaced: opts.onReplaced || null,
        });
        let pageBytes = res.bytes;
        let pageCovered = 0;
        totalReplaced += res.replaced;
        allSkipped.push.apply(allSkipped, res.skipped);

        // ② 再用遮盖处理剩下的中文类（字体里没字形，只能盖）
        if (coverRanges) {
          const cov = await coverOnPage(pageBytes, fonts, doc, p + 1, coverRanges);
          if (cov && cov.covered) {
            pageBytes = cov.bytes;
            pageCovered = cov.covered;
            totalCovered += cov.covered;
            // v4.0：details 补页码，映射表要显示每处遮盖在第几页
            (cov.details || []).forEach(function (d) {
              coveredDetails.push({ type: d.type, text: d.text, page: d.page || (p + 1) });
            });
          }
        }

        if (!res.replaced && !pageCovered) continue;
        // 重新压缩（保持 FlateDecode，避免文件变大且不破坏阅读器预期）
        const packed = await pdfMod.deflate(pageBytes);
        patches.set(num, buildStreamObject(doc, num, obj, packed));
      }
    }

    if (!patches.size) {
      return {
        bytes: bytes, replaced: 0, covered: 0, pages: pages.length,
        skipped: allSkipped, coveredDetails: [], changedObjects: 0, undecodable: undecodable,
      };
    }

    const out = rebuild(bytes, doc, patches);
    return {
      bytes: out, replaced: totalReplaced, covered: totalCovered, pages: pages.length,
      skipped: allSkipped, coveredDetails: coveredDetails,
      changedObjects: patches.size, undecodable: undecodable,
    };
  }

  /** 在页面上做遮盖（返回新内容流与遮盖计数） */
  async function coverOnPage(contentBytes, fonts, doc, pageNo, coverRanges) {
    const { coverPage } = coverMod;
    const res = coverPage(contentBytes, fonts, doc, function (pageText) {
      return coverRanges(pageNo, pageText) || [];
    });
    if (!res.covered) return null;
    return {
      bytes: res.bytes,
      covered: res.covered,
      details: res.coveredSpans.map(function (s) {
        return { text: s.text, page: pageNo, type: s.type || '中文类信息' };
      }),
    };
  }

  /** 生成替换用的流对象字节："N 0 obj << ... /Length L /Filter /FlateDecode >> stream ... endstream endobj" */
  function buildStreamObject(doc, num, obj, packed) {
    const enc = new TextEncoder();
    const head = num + ' 0 obj\n<< /Length ' + packed.length + ' /Filter /FlateDecode >>\nstream\n';
    const tail = '\nendstream\nendobj\n';
    const a = enc.encode(head);
    const b = enc.encode(tail);
    const out = new Uint8Array(a.length + packed.length + b.length);
    out.set(a, 0);
    out.set(packed, a.length);
    out.set(b, a.length + packed.length);
    return out;
  }

  /**
   * 重建文件：按对象号排序，未改对象拷贝原始字节区间，改过的用补丁。
   * 重新写 xref 表，保证阅读器能正确读。
   */
  function rebuild(bytes, doc, patches) {
    const enc = new TextEncoder();
    const parts = [];
    const offsets = new Map();
    let len = 0;
    const push = function (u8) {
      parts.push(u8);
      len += u8.length;
    };

    // 头部：%PDF-1.7 + 二进制标记行（必须逐字节，不能用 TextEncoder——它会把 >0x7F 编成双字节）
    push(Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]));   // %PDF-1.7

    push(Uint8Array.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));                      // %âãÏÓ


    const nums = Array.from(doc.offsets.keys()).sort(function (a, b) { return a - b; });
    const maxNum = nums.length ? nums[nums.length - 1] : 0;

    for (const num of nums) {
      offsets.set(num, len);
      if (patches.has(num)) {
        push(patches.get(num));
        continue;
      }
      // 原始对象字节区间：从 offset 到下一个 endobj
      const off = doc.offsets.get(num);
      const end = findObjEnd(bytes, off);
      if (end < 0) continue;
      push(bytes.subarray(off, end));
      push(enc.encode('\n'));
    }

    // xref 表（全量重写，type=n）
    const xrefAt = len;
    const count = maxNum + 1;
    let xref = 'xref\n0 ' + count + '\n';
    xref += '0000000000 65535 f \n';
    for (let i = 1; i < count; i++) {
      const o = offsets.get(i);
      xref += (o == null ? '0000000000 65535 f ' : String(o).padStart(10, '0') + ' 00000 n ') + '\n';
    }
    // trailer：沿用原 trailer 的 Root / Info
    const tr = doc.trailer || {};
    let trailer = 'trailer\n<< /Size ' + count;
    if (tr.Root && tr.Root.__ref) trailer += ' /Root ' + tr.Root.num + ' ' + (tr.Root.gen || 0) + ' R';
    if (tr.Info && tr.Info.__ref) trailer += ' /Info ' + tr.Info.num + ' ' + (tr.Info.gen || 0) + ' R';
    trailer += ' /ID [<' + randomHex(16) + '> <' + randomHex(16) + '>]';
    trailer += ' >>\nstartxref\n' + xrefAt + '\n%%EOF\n';
    push(enc.encode(xref));
    push(enc.encode(trailer));

    let total = 0;
    parts.forEach(function (p) { total += p.length; });
    const out = new Uint8Array(total);
    let o = 0;
    parts.forEach(function (p) { out.set(p, o); o += p.length; });
    return out;
  }

  /** 从对象 offset 找到该对象 endobj 之后的位置 */
  function findObjEnd(bytes, off) {
    const n = bytes.length;
    let i = off;
    // 找 "endobj"
    const sig = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];   // endobj
    while (i < n - 6) {
      if (bytes[i] === sig[0] && bytes[i + 1] === sig[1] && bytes[i + 2] === sig[2] &&
          bytes[i + 3] === sig[3] && bytes[i + 4] === sig[4] && bytes[i + 5] === sig[5]) {
        return i + 6;
      }
      i++;
    }
    return -1;
  }

  function randomHex(n) {
    let s = '';
    for (let i = 0; i < n * 2; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s.toUpperCase();
  }

  return {
    redactPdf: redactPdf,
    rewriteContent: rewriteContent,
    encodeWithFont: encodeWithFont,
  };
});
