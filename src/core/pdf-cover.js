/**
 * pdf-cover.js —— PDF 遮盖式脱敏（v3.8）
 *
 * 为什么需要它：
 *   v3.7 的"等长掩码"只能处理数字/字母类——因为要写回新字，字体里必须有那个字形。
 *   中文姓名、地址、单位名换不了字（子集字体只含本文用过的字），只能保持原文。
 *   但那是"脱不干净"，不能接受。
 *
 * 遮盖式脱敏（业界 standard redaction，Adobe Acrobat / Foxit 都是这么做的）：
 *   1. 找出敏感文字在页面上的**精确位置与宽度**
 *   2. 在原位置画一个**实心黑色矩形**盖住
 *   3. 把原文字的绘制指令**从内容流里删掉**（不是隐藏，是真正移除）
 *
 * 效果：
 *   - 排版、字体、图片、表格线、页眉页脚全部不动（只多了一层矩形）
 *   - 原文彻底消失：选中复制复制不到、搜索搜不到、文字提取提不到
 *   - 任何 PDF 阅读器都能正常显示
 *
 * 与 pdf-redact（等长掩码）的分工：
 *   - 数字/字母类 → pdf-redact 掩码替换（138****5678，最干净，无黑块）
 *   - 中文类     → pdf-cover 黑色遮盖（姓名/地址/单位）
 *   两者都做不了时才报"需人工处理"。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports ? { pdf: require('./pdf.js') } : { pdf: (root.DZ = root.DZ || {}) }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const pdfMod = deps.pdf;
  const str = pdfMod.str;
  const isWs = pdfMod.isWs;
  const isReg = pdfMod.isReg;

  // ---------------------------------------------------------------- 字宽计算
  /**
   * 从字体对象构建"字符 → 宽度（1/1000 em）"查询。
   * SimpleFont 用 /Widths 数组（按 FirstChar 偏移）；Type0 用 /W 数组 + /DW。
   * 查不到的用默认宽度。
   */
  function makeWidthFn(doc, fontDict) {
    const f = fontDict || {};
    if (String(f.Subtype) === 'Type0') {
      const desc = f.DescendantFonts && f.DescendantFonts[0]
        ? doc.deref(f.DescendantFonts[0]) : null;
      const DW = desc && typeof desc.DW === 'number' ? desc.DW : 1000;
      const wmap = new Map();
      const W = desc && desc.W;
      if (Array.isArray(W)) {
        // 形式一：c [w1 w2 …]      形式二：cFirst cLast w
        for (let i = 0; i < W.length; i++) {
          const a = W[i];
          if (Array.isArray(a)) continue;
          const b = W[i + 1];
          if (Array.isArray(b)) {
            for (let k = 0; k < b.length; k++) wmap.set(Number(a) + k, Number(b[k]));
            i += 1;
          } else if (typeof W[i + 2] === 'number') {
            const lo = Number(a), hi = Number(b), w = Number(W[i + 2]);
            for (let c = lo; c <= hi && c - lo < 65536; c++) wmap.set(c, w);
            i += 2;
          }
        }
      }
      return function (code) {
        const w = wmap.has(code) ? wmap.get(code) : DW;
        return w / 1000;
      };
    }

    // SimpleFont
    const first = typeof f.FirstChar === 'number' ? f.FirstChar : 0;
    const widths = Array.isArray(f.Widths) ? f.Widths : null;
    const desc = f.FontDescriptor ? doc.deref(f.FontDescriptor) : null;
    const missing = desc && typeof desc.MissingWidth === 'number' ? desc.MissingWidth : 500;
    return function (code) {
      if (widths && code >= first && code - first < widths.length) {
        const w = Number(widths[code - first]);
        if (isFinite(w)) return w / 1000;
      }
      return missing / 1000;
    };
  }

  // ---------------------------------------------------------------- 内容流扫描
  /**
   * 扫描内容流，找出每一个"文字片段"的**页面坐标**与**字节区间**。
   *
   * 关键点：必须跟踪 q/Q 与 cm 变换，把 Tm 里的坐标换算到页面用户空间，
   * 否则画出来的黑块位置会错。
   *
   * @returns {Array<{text, x, y, width, size, start, end, font}>}
   *   start/end 是该字符串操作数在内容流里的字节区间（用于删除）
   */
  function scanTextSpans(bytes, fonts, doc) {
    const spans = [];
    let i = 0;
    const n = bytes.length;
    let font = null;
    let fontDict = null;
    let fontSize = 0;
    let widthFn = null;
    let tm = [1, 0, 0, 1, 0, 0];
    let tlm = tm.slice();
    let leading = 0;
    let charSpacing = 0, wordSpacing = 0, hScale = 100;
    // 图形状态栈（q/Q）：只关心里面影响坐标的 cm
    const gsStack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    const operands = [];
    let inText = false;

    const mul = function (a, b) {
      return [
        a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
      ];
    };
    const num = function (idx) {
      const v = operands[operands.length - idx];
      if (!v) return 0;
      if (typeof v.num === 'number') return v.num;
      return typeof v === 'number' ? v : 0;
    };
    const arg = function (idx) { return operands[operands.length - idx]; };

    // 把一个"文本空间"的点换算到页面空间
    const toPage = function (x, y) {
      const trm = mul(tm, ctm);
      return { x: trm[4] + x * trm[0] + y * trm[2], y: trm[5] + x * trm[1] + y * trm[3] };
    };
    // 文本实际字号（考虑 tm/ctm 缩放）
    const effSize = function () {
      const trm = mul(tm, ctm);
      const sx = Math.hypot(trm[0], trm[1]);
      const sy = Math.hypot(trm[2], trm[3]);
      return fontSize * Math.max(sx, sy);
    };

    const addSpan = function (rawBytes, text, start, end) {
      if (!text) return;
      const p0 = toPage(0, 0);
      let adv = 0;
      const codeBytes = font && font.type0 ? (font.codeBytes || 2) : 1;
      const codes = [];
      for (let k = 0; k + codeBytes <= rawBytes.length; k += codeBytes) {
        let code = 0;
        for (let q = 0; q < codeBytes; q++) code = code * 256 + rawBytes[k + q];
        codes.push(code);
      }
      for (let k = 0; k < codes.length; k++) {
        const w = widthFn ? widthFn(codes[k]) : 0.5;
        adv += w * (hScale / 100);
        if (codes[k] === 32) adv += wordSpacing / (fontSize || 1);
        adv += charSpacing / (fontSize || 1);
      }
      // 段落宽度（页面单位）= 字符总宽 × 字号，再乘 tm 的 x 缩放
      const trm = mul(tm, ctm);
      const scaleX = Math.hypot(trm[0], trm[1]);
      const width = adv * fontSize * scaleX;
      const size = effSize();
      spans.push({
        text: text,
        x: p0.x,
        y: p0.y,
        width: width,
        size: size,
        start: start,
        end: end,
        font: font,
      });
    };

    while (i < n) {
      const c = bytes[i];
      if (isWs(c)) { i++; continue; }
      if (c === 37) { while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++; continue; }
      if (c === 40 || (c === 60 && bytes[i + 1] !== 60)) {
        const start = i;
        const tk = pdfMod.readToken(bytes, i, null);
        if (!tk) break;
        i = tk.end;
        if (tk.t === 'str') operands.push({ str: tk.v, start: start, end: i });
        continue;
      }
      if (c === 91) {
        const start = i;
        const arr = [];
        i++;
        for (;;) {
          while (i < n && isWs(bytes[i])) i++;
          if (i >= n) break;
          if (bytes[i] === 93) { i++; break; }
          const s2 = i;
          const tk = pdfMod.readToken(bytes, i, null);
          if (!tk) break;
          i = tk.end;
          arr.push({ tk: tk, start: s2, end: i });
        }
        operands.push({ arr: arr, start: start, end: i });
        continue;
      }
      if (c === 47) {
        const start = i; i++;
        while (i < n && isReg(bytes[i])) i++;
        operands.push({ name: str(bytes, start + 1, i) });
        continue;
      }
      if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
        const start = i; i++;
        while (i < n && ((bytes[i] >= 48 && bytes[i] <= 57) || bytes[i] === 46)) i++;
        operands.push({ num: parseFloat(str(bytes, start, i)) });
        continue;
      }
      if (c === 60 && bytes[i + 1] === 60) {
        const tk = pdfMod.readToken(bytes, i, null);
        if (tk) { i = tk.end; operands.push({ dict: true }); continue; }
      }
      const opStart = i;
      while (i < n && isReg(bytes[i])) i++;
      if (i === opStart) { i++; continue; }
      const op = str(bytes, opStart, i);

      switch (op) {
        case 'q': gsStack.push(ctm.slice()); break;
        case 'Q': { const s = gsStack.pop(); if (s) ctm = s; break; }
        case 'cm': {
          const m = [num(6), num(5), num(4), num(3), num(2), num(1)];
          ctm = mul(m, ctm);
          break;
        }
        case 'BT': inText = true; tm = [1, 0, 0, 1, 0, 0]; tlm = tm.slice(); break;
        case 'ET': inText = false; break;
        case 'Tf': {
          const nm = arg(2) && arg(2).name;
          font = nm && fonts[nm] ? fonts[nm] : null;
          fontDict = nm && fonts[nm] ? fonts[nm].dict : null;
          widthFn = fontDict ? makeWidthFn(doc, fontDict) : null;
          fontSize = num(1);
          break;
        }
        case 'Tm': tm = [num(6), num(5), num(4), num(3), num(2), num(1)]; tlm = tm.slice(); break;
        case 'Td': tlm = mul([1, 0, 0, 1, num(2), num(1)], tlm); tm = tlm.slice(); break;
        case 'TD': leading = -num(1); tlm = mul([1, 0, 0, 1, num(2), num(1)], tlm); tm = tlm.slice(); break;
        case 'T*': tlm = mul([1, 0, 0, 1, 0, -leading], tlm); tm = tlm.slice(); break;
        case 'TL': leading = num(1); break;
        case 'Tc': charSpacing = num(1); break;
        case 'Tw': wordSpacing = num(1); break;
        case 'Tz': hScale = num(1); break;
        case 'Tj': {
          const it = operands[operands.length - 1];
          if (inText && it && it.str && font && font.decode) {
            addSpan(it.str, font.decode(it.str), it.start, it.end);
          }
          break;
        }
        case 'TJ': {
          const it = operands[operands.length - 1];
          if (inText && it && it.arr && font && font.decode) {
            const strs = it.arr.filter(function (x) { return x.tk.t === 'str'; });
            for (const s3 of strs) {
              addSpan(s3.tk.v, font.decode(s3.tk.v), s3.start, s3.end);
            }
          }
          break;
        }
        case "'":
        case '"': {
          const it = operands[operands.length - 1];
          if (inText && it && it.str && font && font.decode) {
            addSpan(it.str, font.decode(it.str), it.start, it.end);
          }
          break;
        }
        default: break;
      }
      operands.length = 0;
    }
    return spans;
  }

  // ---------------------------------------------------------------- 遮盖绘制
  /**
   * 在原文字位置画黑色实心矩形，并删除原文字的绘制指令。
   *
   * 实现：
   *   - 从内容流里删掉被遮盖的文字操作数（Tj 的字符串 / TJ 的字符串项）
   *   - 在内容流末尾追加绘制矩形的指令（用 q ... Q 包裹，不影响原有状态）
   *   - 矩形覆盖文字基线上下一段范围（基线 ±0.75×字号），确保盖住
   *
   * @param {Uint8Array} bytes 原始内容流（已解压）
   * @param {Array} spans scanTextSpans 的结果
   * @param {Function} shouldCover (span) → {cover:boolean, color?:'black'|'white'}
   * @returns {{bytes:Uint8Array, covered:number}}
   */
  function coverSpans(bytes, spans, shouldCover) {
    const delRanges = [];
    const rects = [];
    for (const sp of spans) {
      const d = shouldCover(sp);
      if (!d || !d.cover) continue;
      delRanges.push([sp.start, sp.end]);
      // 矩形：左 = x，下 = y - 0.25×size（基线下方），高 = 1.0×size
      const pad = sp.size * 0.12;
      const w = Math.max(sp.width, sp.size * 0.5);
      rects.push({
        x: sp.x - pad,
        y: sp.y - sp.size * 0.22,
        w: w + pad * 2,
        h: sp.size * 1.02,
      });
    }
    if (!rects.length) return { bytes: bytes, covered: 0 };

    // 1) 删除原文字操作数（按区间从后往前替换为空）
    delRanges.sort(function (a, b) { return b[0] - a[0]; });
    const parts = [];
    let cursor = bytes.length;
    for (const r of delRanges) {
      if (r[1] > cursor) continue;
      if (cursor > r[1]) parts.unshift(bytes.subarray(r[1], cursor));
      cursor = r[0];
    }
    if (cursor > 0) parts.unshift(bytes.subarray(0, cursor));
    let total = 0;
    parts.forEach(function (p) { total += p.length; });
    const stripped = new Uint8Array(total);
    let o = 0;
    parts.forEach(function (p) { stripped.set(p, o); o += p.length; });

    // 2) 追加遮盖矩形
    let cmd = '\nq\n1 1 1 rg\n';     // 先用白色铺底（防止底层文字透出）
    for (const r of rects) {
      cmd += 'q ' + f(r.w) + ' 0 0 ' + f(r.h) + ' ' + f(r.x) + ' ' + f(r.y) + ' cm 0 0 1 1 re f Q\n';
    }
    cmd += 'Q\n';
    cmd += 'q\n';
    for (const r of rects) {
      cmd += f(r.x) + ' ' + f(r.y) + ' ' + f(r.w) + ' ' + f(r.h) + ' re f\n';
    }
    cmd += 'Q\n';
    const add = new TextEncoder().encode(cmd);
    const out = new Uint8Array(stripped.length + add.length);
    out.set(stripped, 0);
    out.set(add, stripped.length);
    return { bytes: out, covered: rects.length };
  }

  function f(v) {
    return (Math.round(v * 1000) / 1000).toString();
  }

  /**
   * 把一页的所有片段按阅读顺序拼成整页文字，并记录每个字符属于哪个片段。
   *
   * 为什么要合并：PDF 里的文字是被拆成很多小片段绘制的（一个字一个片段很常见），
   * 而"贵州电网有限责任公司"这种单位名往往横跨 5-10 个片段。
   * 必须在整页文字上跑规则，才能找到完整的敏感区间；再反查回片段去画遮盖。
   *
   * @returns {{text:string, charToSpan:Array<{spanIndex:number, charIndex:number}>}}
   */
  function joinSpans(spans) {
    let text = '';
    const map = [];
    for (let i = 0; i < spans.length; i++) {
      const t = spans[i].text;
      for (let k = 0; k < t.length; k++) {
        map.push({ spanIndex: i, charIndex: k });
      }
      text += t;
    }
    return { text: text, charToSpan: map };
  }

  /**
   * 把"整页文字上的区间"映射回"哪些片段要被整体遮盖"。
   * 一个片段只要有任一字符落在敏感区间内，就整片段遮盖
   * （因为片段内的字通常属于同一个词，部分遮盖会露出半个字）。
   *
   * @param {Array} spans
   * @param {Array<{start:number,end:number}>} ranges 整页文字里的区间
   * @returns {Set<number>} 需要遮盖的片段索引
   */
  function spanSetForRanges(spans, ranges, charToSpan) {
    const set = new Set();
    for (const r of ranges) {
      for (let i = r.start; i < r.end && i < charToSpan.length; i++) {
        if (i < 0) continue;
        set.add(charToSpan[i].spanIndex);
      }
    }
    return set;
  }

  /**
   * 遮盖式脱敏的完整页面处理：扫描 → 整页文字 → 找敏感区间 → 遮盖。
   *
   * @param {Uint8Array} contentBytes 内容流（已解压）
   * @param {object} fonts buildFonts 结果
   * @param {object} doc parseDocument 结果
   * @param {Function} findRanges (pageText) → Array<{start,end,type}>
   * @returns {{bytes:Uint8Array, covered:number, coveredSpans:Array, pageText:string}}
   */
  function coverPage(contentBytes, fonts, doc, findRanges) {
    const spans = scanTextSpans(contentBytes, fonts, doc);
    const joined = joinSpans(spans);
    const ranges = findRanges(joined.text) || [];
    if (!ranges.length) {
      return { bytes: contentBytes, covered: 0, coveredSpans: [], pageText: joined.text };
    }
    const targets = spanSetForRanges(spans, ranges, joined.charToSpan);
    // 每个片段属于哪个类型（同一片段可能被多个区间覆盖，取第一个）
    const spanType = new Map();
    for (const r of ranges) {
      for (let i = r.start; i < r.end && i < joined.charToSpan.length; i++) {
        const si = joined.charToSpan[i].spanIndex;
        if (!spanType.has(si)) spanType.set(si, r.type);
      }
    }
    return coverByIndex(contentBytes, spans, targets, joined.text, spanType);
  }

  /** 按片段索引集合遮盖 */
  function coverByIndex(bytes, spans, targetSet, pageText, spanType) {
    const delRanges = [];
    const rects = [];
    const coveredSpans = [];
    for (let i = 0; i < spans.length; i++) {
      if (!targetSet.has(i)) continue;
      const sp = spans[i];
      delRanges.push([sp.start, sp.end]);
      const pad = sp.size * 0.1;
      const w = Math.max(sp.width, sp.size * 0.5);
      rects.push({
        x: sp.x - pad,
        y: sp.y - sp.size * 0.24,
        w: w + pad * 2,
        h: sp.size * 1.06,
      });
      coveredSpans.push({ text: sp.text, x: sp.x, y: sp.y, type: (spanType && spanType.get(i)) || '中文类信息' });
    }
    if (!rects.length) return { bytes: bytes, covered: 0, coveredSpans: [], pageText: pageText };

    // 删除原文字操作数
    delRanges.sort(function (a, b) { return b[0] - a[0]; });
    const parts = [];
    let cursor = bytes.length;
    for (const r of delRanges) {
      if (r[1] > cursor) continue;
      if (cursor > r[1]) parts.unshift(bytes.subarray(r[1], cursor));
      cursor = r[0];
    }
    if (cursor > 0) parts.unshift(bytes.subarray(0, cursor));
    let total = 0;
    parts.forEach(function (p) { total += p.length; });
    const stripped = new Uint8Array(total);
    let o = 0;
    parts.forEach(function (p) { stripped.set(p, o); o += p.length; });

    // 追加遮盖矩形（纯黑，不透明）
    let cmd = '\nq\n0 0 0 rg\n';
    for (const r of rects) {
      cmd += f(r.x) + ' ' + f(r.y) + ' ' + f(r.w) + ' ' + f(r.h) + ' re f\n';
    }
    cmd += 'Q\n';
    const add = new TextEncoder().encode(cmd);
    const out = new Uint8Array(stripped.length + add.length);
    out.set(stripped, 0);
    out.set(add, stripped.length);
    return { bytes: out, covered: rects.length, coveredSpans: coveredSpans, pageText: pageText };
  }

  return {
    scanTextSpans: scanTextSpans,
    coverPage: coverPage,
    coverByIndex: coverByIndex,
    coverSpans: coverSpans,
    joinSpans: joinSpans,
    spanSetForRanges: spanSetForRanges,
    makeWidthFn: makeWidthFn,
  };
});
