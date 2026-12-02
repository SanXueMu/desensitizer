/**
 * test/pdf-fixture.js —— PDF 测试夹具（v3.6）
 *
 * 全部 PDF 都由代码现场合成，**不含任何真实文件与个人信息**。
 * 真实文件回归改为可选：仅当环境变量 PDF_SAMPLES 显式给出路径时才跑，
 * 且只断言"能读出文字 / 无乱码"，不落盘、不打印正文。
 */
'use strict';

/** 拼一个最小 PDF（单页、单字体、给定内容流） */
function buildPdf(opts) {
  opts = opts || {};
  const enc = new TextEncoder();
  const content = opts.content || 'BT /F1 12 Tf 72 700 Td (Hello) Tj ET';
  const parts = [];
  const offsets = [];
  let len = 0;
  const push = function (s) { const b = enc.encode(s); parts.push(Buffer.from(b)); len += b.length; };
  const obj = function (n, body, stream) {
    offsets[n] = len;
    push(n + ' 0 obj\n' + body);
    if (stream != null) push('\nstream\n' + stream + '\nendstream');
    push('\nendobj\n');
  };

  push('%PDF-1.7\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R'
    + ' /Resources << /Font << /F1 5 0 R >> >> >>');
  obj(4, '<< /Length ' + content.length + ' >>', content);
  obj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const xrefPos = len;
  push('xref\n0 6\n0000000000 65535 f \n');
  for (let i = 1; i <= 5; i++) push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
  push('trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n');
  return Buffer.concat(parts);
}

/**
 * 拼一个带中文 ToUnicode CMap 的 PDF（Type0 / Identity-H）。
 * 每个字分配一个 CID，CMap 走 bfchar。
 */
function buildCjkPdf(text) {
  const enc = new TextEncoder();
  const cids = [];
  const bfchars = [];
  for (let i = 0; i < text.length; i++) {
    const cid = i + 1;
    cids.push(cid);
    bfchars.push('<' + cid.toString(16).toUpperCase().padStart(4, '0') + '> <'
      + text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0') + '>');
  }
  const cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n'
    + '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n'
    + '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
    + bfchars.length + ' beginbfchar\n' + bfchars.join('\n') + '\nendbfchar\nendcmap\n'
    + 'CMapName currentdict /CMap defineresource pop\nend\nend\n';
  const hex = cids.map(function (c) { return c.toString(16).toUpperCase().padStart(4, '0'); }).join('');
  const content = 'BT /F1 14 Tf 72 700 Td <' + hex + '> Tj ET';

  const parts = [];
  const offsets = [];
  let len = 0;
  const push = function (s) { const b = enc.encode(s); parts.push(Buffer.from(b)); len += b.length; };
  const obj = function (n, body, stream) {
    offsets[n] = len;
    push(n + ' 0 obj\n' + body);
    if (stream != null) push('\nstream\n' + stream + '\nendstream');
    push('\nendobj\n');
  };
  push('%PDF-1.7\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R'
    + ' /Resources << /Font << /F1 5 0 R >> >> >>');
  obj(4, '<< /Length ' + content.length + ' >>', content);
  obj(5, '<< /Type /Font /Subtype /Type0 /BaseFont /Foo /Encoding /Identity-H /ToUnicode 6 0 R >>');
  obj(6, '<< /Length ' + cmap.length + ' >>', cmap);
  const xrefPos = len;
  push('xref\n0 7\n0000000000 65535 f \n');
  for (let i = 1; i <= 6; i++) push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
  push('trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n');
  return Buffer.concat(parts);
}

/**
 * 拼一个"文字版简历"形态的 PDF：顶部大字号标题（2-4 字姓名）+ 正文。
 * 用于验证版式层"标题姓名"候选，内容全部是虚构的测试数据。
 */
function buildTitleNamePdf(name, body) {
  name = name || '张示例';
  body = body || ['联系手机：13800001111', '电子邮箱：test@example.com'];
  const enc = new TextEncoder();
  const all = name + body.join('');
  const cids = [];
  const bfchars = [];
  for (let i = 0; i < all.length; i++) {
    const cid = i + 1;
    cids.push(cid);
    bfchars.push('<' + cid.toString(16).toUpperCase().padStart(4, '0') + '> <'
      + all.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0') + '>');
  }
  const cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n'
    + '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n'
    + '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
    + bfchars.length + ' beginbfchar\n' + bfchars.join('\n') + '\nendbfchar\nendcmap\n'
    + 'CMapName currentdict /CMap defineresource pop\nend\nend\n';
  const hexOf = function (from, to) {
    return cids.slice(from, to).map(function (c) { return c.toString(16).toUpperCase().padStart(4, '0'); }).join('');
  };
  // 标题：字号 32，位置靠上；正文：字号 12，逐行下移（行距远大于字号 → 分段）
  let content = 'BT /F1 32 Tf 72 760 Td <' + hexOf(0, name.length) + '> Tj ET\n';
  let at = name.length;
  body.forEach(function (line, i) {
    content += 'BT /F1 12 Tf 72 ' + (700 - i * 40) + ' Td <' + hexOf(at, at + line.length) + '> Tj ET\n';
    at += line.length;
  });

  const parts = [];
  const offsets = [];
  let len = 0;
  const push = function (s) { const b = enc.encode(s); parts.push(Buffer.from(b)); len += b.length; };
  const obj = function (n, bodyText, stream) {
    offsets[n] = len;
    push(n + ' 0 obj\n' + bodyText);
    if (stream != null) push('\nstream\n' + stream + '\nendstream');
    push('\nendobj\n');
  };
  push('%PDF-1.7\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R'
    + ' /Resources << /Font << /F1 5 0 R >> >> >>');
  obj(4, '<< /Length ' + content.length + ' >>', content);
  obj(5, '<< /Type /Font /Subtype /Type0 /BaseFont /Foo /Encoding /Identity-H /ToUnicode 6 0 R >>');
  obj(6, '<< /Length ' + cmap.length + ' >>', cmap);
  const xrefPos = len;
  push('xref\n0 7\n0000000000 65535 f \n');
  for (let i = 1; i <= 6; i++) push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
  push('trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n');
  return Buffer.concat(parts);
}

/**
 * 拼一个"多片段排版"的 PDF：每个字单独一个 BT/ET + Tm 定位，
 * 模拟 WPS / Word 导出的真实形态。用来验证遮盖式脱敏的定位精度。
 * @param {Array<{x:number,y:number,size:number,text:string}>} items
 */
function buildSpanPdf(items) {
  const enc = new TextEncoder();
  const chars = [];
  for (const it of items) for (const ch of it.text) if (chars.indexOf(ch) < 0) chars.push(ch);
  const cidOf = new Map();
  chars.forEach(function (ch, i) { cidOf.set(ch, i + 1); });
  const bfchars = chars.map(function (ch, i) {
    return '<' + (i + 1).toString(16).toUpperCase().padStart(4, '0') + '> <'
      + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0') + '>';
  });
  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    bfchars.length + ' beginbfchar',
    bfchars.join('\n'),
    'endbfchar',
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
    '',
  ].join('\n');

  let content = '';
  for (const it of items) {
    const hex = Array.from(it.text).map(function (ch) {
      return cidOf.get(ch).toString(16).toUpperCase().padStart(4, '0');
    }).join('');
    content += 'BT /F1 ' + it.size + ' Tf 1 0 0 1 ' + it.x + ' ' + it.y + ' Tm <' + hex + '> Tj ET\n';
  }

  const parts = [];
  const offsets = [];
  let len = 0;
  const push = function (str) { const b = enc.encode(str); parts.push(Buffer.from(b)); len += b.length; };
  const obj = function (n, body, stream) {
    offsets[n] = len;
    push(n + ' 0 obj\n' + body);
    if (stream != null) push('\nstream\n' + stream + '\nendstream');
    push('\nendobj\n');
  };
  push('%PDF-1.7\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R'
    + ' /Resources << /Font << /F1 5 0 R >> >> >>');
  obj(4, '<< /Length ' + content.length + ' >>', content);
  obj(5, '<< /Type /Font /Subtype /Type0 /BaseFont /Foo /Encoding /Identity-H /ToUnicode 6 0 R'
    + ' /DescendantFonts [7 0 R] >>');
  obj(6, '<< /Length ' + cmap.length + ' >>', cmap);
  obj(7, '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Foo /DW 1000 >>');
  const xrefPos = len;
  push('xref\n0 8\n0000000000 65535 f \n');
  for (let i = 1; i <= 7; i++) push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
  push('trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n');
  return Buffer.concat(parts);
}

module.exports = {
  buildPdf: buildPdf,
  buildCjkPdf: buildCjkPdf,
  buildTitleNamePdf: buildTitleNamePdf,
  buildSpanPdf: buildSpanPdf,
};
