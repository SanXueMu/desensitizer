/**
 * test/sniff.js —— 真实格式识别回归测试（v3.5 新增）
 *
 * 覆盖：
 *   A. detectFormat：按 magic bytes 判定 cfb / zip / rtf / html / xml / text / binary / empty
 *   B. zipNames / zipKind：只读中央目录就能分清 docx、xlsx 与普通 zip
 *   C. sniffCharset：BOM、<meta charset>、<?xml encoding>、UTF-8 严格解码、GBK 兜底
 *   D. decodeEntities / toParagraphs：网页实体与空行归一
 *   E. htmlToText：GBK 编码、无 charset 声明的网页（Domino 打印页形态）能读出中文
 *   F. rtfToText：\ansicpg936 + \uNNNN 转义、\par 分段、\* 目标组跳过
 *   G. pipeline.resolveKind：扩展名与实际内容不一致时按内容改判（.doc→docx / .wps→doc / .doc→html / .rtf）
 *
 * 跑法：node test/sniff.js（需要支持 CompressionStream('deflate-raw') 的 Node，≥20）
 */
'use strict';

const { createZip } = require('../core/zip.js');
const sniff = require('../core/sniff.js');
const pipeline = require('../core/pipeline.js');

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

function eq(name, actual, expected) {
  ok(name + ' = ' + JSON.stringify(expected), actual === expected, '实际 ' + JSON.stringify(actual));
}

const ENC = new TextEncoder();

/** 拼一个 CFB（97-2003 复合文档）文件头，够 detectFormat 判定即可 */
function cfbHead() {
  const b = new Uint8Array(512);
  b.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  return b;
}

/** 把文本按 GB18030/GBK 编码（Node 无 TextEncoder('gbk')，用查表法造常用字） */
const GBK_TABLE = {
  公: [0xb9, 0xab], 司: [0xcb, 0xbe], 收: [0xca, 0xd5], 文: [0xce, 0xc4],
  件: [0xbc, 0xfe], 处: [0xb4, 0xa6], 理: [0xc0, 0xed], 单: [0xb5, 0xa5],
  测: [0xb2, 0xe2], 试: [0xca, 0xd4], 通: [0xcd, 0xa8], 知: [0xd6, 0xaa],
  中: [0xd6, 0xd0], 国: [0xb9, 0xfa], 移: [0xd2, 0xc6], 动: [0xb6, 0xaf],
  正: [0xd5, 0xfd], 段: [0xb6, 0xce], 落: [0xc2, 0xe4],
  结: [0xbd, 0xe1], 尾: [0xce, 0xb2],
};
function gbk(str) {
  const out = [];
  for (const ch of str) {
    const bytes = GBK_TABLE[ch];
    if (bytes) out.push(bytes[0], bytes[1]);
    else if (ch.charCodeAt(0) < 0x80) out.push(ch.charCodeAt(0));
    else throw new Error('GBK 表里没有这个字：' + ch);
  }
  return new Uint8Array(out);
}

function concat(parts) {
  let n = 0;
  parts.forEach(function (p) { n += p.length; });
  const out = new Uint8Array(n);
  let off = 0;
  parts.forEach(function (p) { out.set(p, off); off += p.length; });
  return out;
}

const CT = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/></Types>';
const RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '</Relationships>';
const DOC = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:body><w:p><w:r><w:t>测试正文</w:t></w:r></w:p></w:body></w:document>';

async function makeDocx() {
  return createZip([
    { name: '[Content_Types].xml', data: ENC.encode(CT) },
    { name: '_rels/.rels', data: ENC.encode(RELS) },
    { name: 'word/document.xml', data: ENC.encode(DOC) },
  ]);
}

async function makePlainZip() {
  return createZip([{ name: 'readme.txt', data: ENC.encode('没什么用的压缩包') }]);
}

/** 造一个 File（Node ≥20 有全局 File） */
function mkFile(name, bytes) {
  return new File([bytes], name, { type: 'application/octet-stream' });
}

(async function main() {
  console.log('\nA. detectFormat 按 magic bytes 判定');
  eq('空字节', sniff.detectFormat(new Uint8Array(0)), 'empty');
  eq('CFB 文件头', sniff.detectFormat(cfbHead()), 'cfb');
  eq('ZIP 文件头', sniff.detectFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0])), 'zip');
  eq('RTF 文件头', sniff.detectFormat(ENC.encode('{\\rtf1\\ansi test}')), 'rtf');
  eq('RTF 前有空白', sniff.detectFormat(ENC.encode('\r\n\r\n  {\\rtf1\\ansi test}')), 'rtf');
  eq('HTML doctype', sniff.detectFormat(ENC.encode('<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN">\r\n<html><body>x</body></html>')), 'html');
  eq('HTML 直接 html 标签', sniff.detectFormat(ENC.encode('<html><head><title>t</title></head><body>x</body></html>')), 'html');
  eq('HTML 前有换行', sniff.detectFormat(ENC.encode('\r\n\r\n<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0">\r\n<html><body>x</body></html>')), 'html');
  eq('XML', sniff.detectFormat(ENC.encode('<?xml version="1.0" encoding="GB2312"?><root>x</root>')), 'xml');
  eq('纯文本', sniff.detectFormat(ENC.encode('手机号 13800138000\n姓名 张三\n')), 'text');
  eq('Markdown 当纯文本', sniff.detectFormat(ENC.encode('# 标题\n\n正文')), 'text');
  eq('含 NUL 的二进制', sniff.detectFormat(new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x00, 0x03])), 'binary');

  console.log('\nB. zipNames / zipKind');
  const docxBytes = await makeDocx();
  const zipNames = require('../core/zip.js').zipNames(docxBytes);
  ok('zipNames 读到 3 个条目', zipNames.length === 3, '实际 ' + JSON.stringify(zipNames));
  ok('zipNames 含 word/document.xml', zipNames.indexOf('word/document.xml') >= 0);
  eq('zipKind 认出 docx', sniff.zipKind(docxBytes), 'docx');
  const plainZip = await makePlainZip();
  eq('zipKind 认出普通 zip', sniff.zipKind(plainZip), 'zip-other');
  eq('zipKind 对垃圾数据返回 broken', sniff.zipKind(ENC.encode('不是 zip')), 'zip-broken');

  console.log('\nC. sniffCharset');
  eq('UTF-8 BOM', sniff.sniffCharset(concat([new Uint8Array([0xef, 0xbb, 0xbf]), ENC.encode('中文')])), 'utf-8');
  eq('UTF-16LE BOM', sniff.sniffCharset(new Uint8Array([0xff, 0xfe, 0x2d, 0x4e])), 'utf-16le');
  eq('meta charset=gb2312 → gb18030',
    sniff.sniffCharset(ENC.encode('<html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312"></head></html>')), 'gb18030');
  eq('meta charset=utf-8',
    sniff.sniffCharset(ENC.encode('<html><head><meta charset="utf-8"></head></html>')), 'utf-8');
  eq('XML 声明 encoding=gbk',
    sniff.sniffCharset(ENC.encode('<?xml version="1.0" encoding="GBK"?><root/>')), 'gb18030');
  eq('无声明但合法 UTF-8', sniff.sniffCharset(ENC.encode('<html><body>中文正文</body></html>')), 'utf-8');
  eq('无声明且非法 UTF-8 → gb18030 兜底',
    sniff.sniffCharset(concat([ENC.encode('<html><body>'), gbk('处理'), ENC.encode('</body></html>')])), 'gb18030');

  console.log('\nD. decodeEntities / toParagraphs');
  eq('常见实体', sniff.decodeEntities('a&nbsp;b&amp;c&lt;d&gt;e&quot;f&apos;g'), 'a b&c<d>e"f\'g');
  eq('数字实体', sniff.decodeEntities('&#65;&#x4e2d;'), 'A中');
  eq('未知实体原样保留', sniff.decodeEntities('&nosuchentity;'), '&nosuchentity;');
  ok('toParagraphs 去空行', JSON.stringify(sniff.toParagraphs('第一行\n\n第二行\r\n  \n第三行')) === JSON.stringify(['第一行', '第二行', '第三行']),
    JSON.stringify(sniff.toParagraphs('第一行\n\n第二行\r\n  \n第三行')));
  eq('toParagraphs 折叠行内空白', sniff.toParagraphs('甲\t \u3000乙')[0], '甲 乙');

  console.log('\nE. htmlToText（GBK、无 charset 声明的网页形态）');
  const dominoHtml = concat([
    ENC.encode('<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">\r\n<html><head>'),
    ENC.encode('<script language="JavaScript">var x = "<b>不该出现</b>";</script>'),
    ENC.encode('</head><body bgcolor="#ffffff"><table class="a"><tr><td>'),
    gbk('公司收文'),
    ENC.encode('</td><td>'),
    gbk('文件处理单'),
    ENC.encode('</td></tr><tr><td>'),
    gbk('通知'),
    ENC.encode('</td></tr></table><p>'),
    gbk('正文段落'),
    ENC.encode('&nbsp;'),
    gbk('结尾'),
    ENC.encode('</p></body></html>'),
  ]);
  const htmlDoc = sniff.htmlToText(dominoHtml);
  eq('网页编码判定为 gb18030', htmlDoc.encoding, 'gb18030');
  ok('网页按块级元素分段', htmlDoc.paragraphs.length === 3, '实际 ' + JSON.stringify(htmlDoc.paragraphs));
  ok('网页中文正确解码', htmlDoc.text.indexOf('公司收文') >= 0 && htmlDoc.text.indexOf('文件处理单') >= 0,
    JSON.stringify(htmlDoc.text));
  ok('script 内容被剔除', htmlDoc.text.indexOf('不该出现') < 0, JSON.stringify(htmlDoc.text));
  ok('&nbsp; 已还原为空格', htmlDoc.text.indexOf('正文段落 结尾') >= 0, JSON.stringify(htmlDoc.paragraphs));
  ok('&nbsp; 不会留下实体字面量', htmlDoc.text.indexOf('&nbsp;') < 0, JSON.stringify(htmlDoc.text));

  console.log('\nF. rtfToText');
  const rtf1 = concat([
    ENC.encode('{\\rtf1\\ansi\\ansicpg936\\deff0{\\fonttbl{\\f0 宋体;}}'),
    ENC.encode('{\\*\\generator Riched20 10.0;}\\pard\\f0\\fs24 '),
    gbk('测试'),
    ENC.encode('\\par '),
    gbk('通知'),
    ENC.encode('\\par }'),
  ]);
  const rtfDoc = sniff.rtfToText(rtf1);
  eq('RTF 编码取自 \\ansicpg936', rtfDoc.encoding, 'gb18030');
  ok('RTF 读出 2 段', rtfDoc.paragraphs.length === 2, JSON.stringify(rtfDoc.paragraphs));
  ok('RTF 中文正确解码', rtfDoc.text.indexOf('测试') >= 0 && rtfDoc.text.indexOf('通知') >= 0, JSON.stringify(rtfDoc.text));
  ok('RTF 跳过 fonttbl/generator 目标组', rtfDoc.text.indexOf('宋体') < 0 && rtfDoc.text.indexOf('Riched') < 0, JSON.stringify(rtfDoc.text));
  const rtf2 = ENC.encode('{\\rtf1\\ansi\\uc1\\u27979 ?\\u35797 ?\\par}');
  const rtf2Doc = sniff.rtfToText(rtf2);
  eq('\\uNNNN 转义还原', rtf2Doc.paragraphs[0], '测试');

  console.log('\nG. pipeline.resolveKind 按内容改判');
  eq('resolveKind 对纯文本扩展名不嗅探', (await pipeline.resolveKind(mkFile('a.txt', ENC.encode('x')), '.txt')).format, null);
  const docxAsDoc = await pipeline.resolveKind(mkFile('论文.doc', docxBytes), '.doc');
  eq('.doc 实为 docx → docx', docxAsDoc.kind, 'docx');
  const cfbAsWps = await pipeline.resolveKind(mkFile('制度.wps', cfbHead()), '.wps');
  eq('.wps 实为 CFB → doc', cfbAsWps.kind, 'doc');
  const htmlAsDoc = await pipeline.resolveKind(mkFile('来文.doc', dominoHtml), '.doc');
  eq('.doc 实为 HTML → html', htmlAsDoc.kind, 'html');
  eq('.doc 实为 HTML → 编码 gb18030', htmlAsDoc.encoding, 'gb18030');
  const rtfAsDoc = await pipeline.resolveKind(mkFile('文件.doc', rtf1), '.doc');
  eq('.doc 实为 RTF → rtf', rtfAsDoc.kind, 'rtf');
  const txtAsDoc = await pipeline.resolveKind(mkFile('日志.doc', ENC.encode('纯文本内容\n第二行')), '.doc');
  eq('.doc 实为纯文本 → text', txtAsDoc.kind, 'text');
  let zipErr = '';
  try { await pipeline.resolveKind(mkFile('包.doc', plainZip), '.doc'); } catch (e) { zipErr = e.message; }
  ok('普通 zip 改扩展名 → 明确报错', zipErr.indexOf('ZIP 压缩包') >= 0, zipErr);
  let binErr = '';
  try { await pipeline.resolveKind(mkFile('垃圾.doc', new Uint8Array([0x4d, 0x5a, 0x90, 0x00])), '.doc'); } catch (e) { binErr = e.message; }
  ok('二进制垃圾 → 明确报错', binErr.indexOf('读不出可脱敏的文字') >= 0, binErr);
  let xlsErr = '';
  try { await pipeline.resolveKind(mkFile('旧表.xls', cfbHead()), '.xls'); } catch (e) { xlsErr = e.message; }
  ok('旧版 .xls 仍是 UNSUPPORTED 提示', xlsErr.indexOf('另存为 .xlsx') >= 0, xlsErr);

  console.log('\nH. 输出名统一为 .docx');
  eq('.doc 输出名', pipeline.docxOutName('合同.doc'), '合同_已脱敏.docx');
  eq('.wps 输出名', pipeline.docxOutName('制度.wps'), '制度_已脱敏.docx');
  eq('.wpt 输出名', pipeline.docxOutName('模板.wpt'), '模板_已脱敏.docx');
  eq('.rtf 输出名', pipeline.docxOutName('说明.rtf'), '说明_已脱敏.docx');
  eq('.html 输出名', pipeline.docxOutName('来文.html'), '来文_已脱敏.docx');
  eq('.docx 输出名不变形', pipeline.docxOutName('正式文档.docx'), '正式文档_已脱敏.docx');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败\n');
  process.exit(fail ? 1 : 0);
})();
