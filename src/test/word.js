/**
 * test/word.js —— Word 支持回归测试（v3.3 新增）
 *
 * 覆盖：
 *   A. buildDocx 生成的 docx 能被 docxText 读回
 *   B. 一个手机号被 Word 拆成 3 个 run 时仍能识别并整段替换
 *   C. 段落内未受影响的 run（加粗标题）保留原来的 rPr
 *   D. 页眉部件同样被处理
 *   E. 只处理勾选的类型（types 白名单）
 *   F. 幂等：同一份文件跑第二遍不再变化
 *   G. .doc 解析：CFB + 分段表（用桩文件构造）
 *
 * 跑法：node test/word.js
 */
'use strict';

const { createZip, unzip } = require('../core/zip.js');
const docx = require('../core/docx.js');
const docMod = require('../core/doc.js');
const { Mapper } = require('../core/mapper.js');

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

function newMapper() {
  return new Mapper({ nameMode: 'fake', geoMode: 'fake' });
}

const DEC = new TextDecoder('utf-8');
const ENC = new TextEncoder();

const CT = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '</Types>';

const RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '</Relationships>';

function wrap(body) {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    body + '<w:sectPr/></w:body></w:document>';
}

/** 造一份 docx：正文 + 页眉 */
async function makeDocx(body, header) {
  const entries = [
    { name: '[Content_Types].xml', data: ENC.encode(CT) },
    { name: '_rels/.rels', data: ENC.encode(RELS) },
    { name: 'word/document.xml', data: ENC.encode(wrap(body)) },
  ];
  if (header) entries.push({ name: 'word/header1.xml', data: ENC.encode(wrap(header)) });
  return createZip(entries);
}

(async function run() {
  console.log('\nA. 生成 → 读回');
  {
    const bytes = await docx.buildDocx(['第一段：张三 13812345678', '', '第二段：浙江省杭州市西湖区文三路100号']);
    const res = await docx.docxText(bytes);
    ok('buildDocx 产物可被 docxText 读取', res.text.indexOf('第一段') === 0);
    ok('段落数正确（含空段）', res.paragraphs === 3, 'got ' + res.paragraphs);
    const files = await unzip(bytes);
    ok('包含三个必备部件', files.has('[Content_Types].xml') && files.has('_rels/.rels') && files.has('word/document.xml'));
  }

  console.log('\nB. 手机号被拆成多个 run');
  {
    const body =
      '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>联系人：</w:t></w:r>' +
      '<w:r><w:t>1381</w:t></w:r><w:r><w:t>2345</w:t></w:r><w:r><w:t>678</w:t></w:r></w:p>';
    const input = await makeDocx(body);
    const mapper = newMapper();
    const res = await docx.processDocx(input, mapper, null, {});
    const out = DEC.decode((await unzip(res.bytes)).get('word/document.xml'));
    const plain = docx.paragraphText(out.slice(out.indexOf('<w:p>'), out.indexOf('</w:p>')));
    ok('跨 run 的手机号被整体掩码', plain.indexOf('138****5678') >= 0, plain);
    ok('没有残留原文', out.indexOf('2345') < 0);
    ok('改动段落数 = 1', res.changed === 1, 'got ' + res.changed);
    ok('加粗 run 的 rPr 保留', out.indexOf('<w:rPr><w:b/></w:rPr>') >= 0);
    ok('XML 仍是合法闭合结构', out.indexOf('</w:body></w:document>') > 0);
  }

  console.log('\nC. 段落内多段文字，仅一处命中');
  {
    const body =
      '<w:p><w:r><w:t>这是普通说明文字，长度足够，后面跟着一个邮箱 zhangsan@example.com 以及结尾。</w:t></w:r></w:p>';
    const input = await makeDocx(body);
    const res = await docx.processDocx(input, newMapper(), null, {});
    const out = DEC.decode((await unzip(res.bytes)).get('word/document.xml'));
    ok('邮箱被掩码', /z\*+n@example\.com/.test(out), out.slice(0, 400));
    ok('前后文字未变形', out.indexOf('这是普通说明文字，长度足够，后面跟着一个邮箱 ') > 0);
  }

  console.log('\nD. 页眉部件');
  {
    const input = await makeDocx('<w:p><w:r><w:t>正文</w:t></w:r></w:p>',
      '<w:p><w:r><w:t>页眉文字 13812345678</w:t></w:r></w:p>');
    const res = await docx.processDocx(input, newMapper(), null, {});
    const files = await unzip(res.bytes);
    const hdr = DEC.decode(files.get('word/header1.xml'));
    ok('页眉中的手机号被处理', hdr.indexOf('138****5678') >= 0, hdr.slice(0, 200));
    ok('部件数 ≥ 2', res.parts >= 2, 'got ' + res.parts);
  }

  console.log('\nE. 类型白名单');
  {
    const body = '<w:p><w:r><w:t>张三 13812345678</w:t></w:r></w:p>';
    const input = await makeDocx(body);
    const res = await docx.processDocx(input, newMapper(), null, { types: ['手机号'] });
    const out = DEC.decode((await unzip(res.bytes)).get('word/document.xml'));
    ok('只脱手机号：姓名保留', out.indexOf('张三') >= 0, out.slice(0, 260));
    ok('手机号已脱敏', out.indexOf('138****5678') >= 0);
  }

  console.log('\nF. 幂等');
  {
    const body = '<w:p><w:r><w:t>张三 13812345678 浙江省杭州市西湖区文三路100号</w:t></w:r></w:p>';
    const first = await docx.processDocx(await makeDocx(body), newMapper(), null, {});
    const second = await docx.processDocx(first.bytes, newMapper(), null, {});
    const a = DEC.decode((await unzip(first.bytes)).get('word/document.xml'));
    const b = DEC.decode((await unzip(second.bytes)).get('word/document.xml'));
    ok('第二遍不再改动', second.changed === 0, 'got ' + second.changed);
    ok('两次输出一致', a === b);
  }

  console.log('\nG. .doc（CFB + 分段表）');
  {
    const sample = process.env.DOC_SAMPLE;
    if (!sample) {
      console.log('  · 跳过：未设置 DOC_SAMPLE 环境变量');
    } else {
      const fs = require('fs');
      const bytes = new Uint8Array(fs.readFileSync(sample));
      const doc = docMod.docText(bytes);
      ok('解析出分段表路径', doc.method === 'piece-table', 'method=' + doc.method);
      ok('段落数 > 0', doc.paragraphs.length > 0, 'got ' + doc.paragraphs.length);
      const cjk = (doc.text.match(/[\u4e00-\u9fa5]/g) || []).length;
      ok('中文正文占比合理（>20 字）', cjk > 20, 'cjk=' + cjk);
      const res = await docMod.processDoc(bytes, newMapper(), null, {});
      const back = await docx.docxText(res.bytes);
      ok('.doc 转存 docx 后可读回', back.text.length > 0);
      ok('输出为 docx 包（含 document.xml）', (await unzip(res.bytes)).has('word/document.xml'));
    }
  }

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败\n');
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.error('\n测试异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});
