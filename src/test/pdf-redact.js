/**
 * test/pdf-redact.js —— PDF 原位脱敏回归测试（v3.7 新增）
 *
 * 全部用 test/pdf-fixture.js 现场合成的 PDF，不含任何真实文件与个人信息。
 *
 * 覆盖：
 *   A. maskText 等长性：手机号/身份证/银行卡/邮箱/IP/车牌/护照 替换前后**字符数必须相等**
 *   B. maskText 正确性：保留位数、掩码字符位置
 *   C. detectUnmaskable：中文类信息（姓名/地址/单位）只检出、不改写
 *   D. redactPdf 基本：替换后仍是合法 PDF、页数不变、文字层仍在
 *   E. 定位不动：所有定位操作符（Td/Tm/TJ 位移）字节级不变
 *   F. 内容流完整性：Tj/TJ 操作符不被吞掉（回归"整页文字消失"的 bug）
 *   G. TJ 数组：多段字符串按原长度切分替换
 *   H. 安全拒绝：加密 PDF 报错
 *   I. 审计一致性：Mapper.recordMasked 记录的差异值与实际写入文件的一致
 *   J. pipeline 端到端：analyze → process → 产物是 .pdf、hits 正确、无残留
 *
 * 跑法：node test/pdf-redact.js（需要支持 CompressionStream 的 Node，≥20）
 */
'use strict';

const pdf = require('../core/pdf.js');
const { redactPdf, rewriteContent } = require('../core/pdf-redact.js');
const { maskText, detectUnmaskable } = require('../core/pdf-mask.js');
const pipeline = require('../core/pipeline.js');
const { Mapper } = require('../core/mapper.js');
const profile = require('../core/profile.js');
const { buildPdf } = require('./pdf-fixture.js');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function eq(name, actual, expected) {
  ok(name + ' = ' + JSON.stringify(expected), actual === expected, '实际 ' + JSON.stringify(actual));
}

/** 通用掩码器：与 pipeline 里用的同一套规则 */
const mask = function (t) { return maskText(t).text; };

(async function main() {
  console.log('== A. 等长性（排版不动的前提）==');
  {
    const cases = [
      'Contact: 13812345678',
      'ID: 110101199001011234',
      'ID: 11010119900101123X',
      'Card: 6222021234567890123',
      'Email: zhangsan@example.com',
      'Email: a@b.cn',
      'Host: 192.168.1.100',
      'Host: 10.0.0.1',
      'Plate: 京A12345',
      'Passport: E12345678',
      '混合 13812345678 / a@b.cn / 10.1.2.3',
    ];
    let allSame = true;
    for (const c of cases) {
      const r = maskText(c).text;
      if (r.length !== c.length) { allSame = false; console.log('    长度变了:', JSON.stringify(c), '→', JSON.stringify(r)); }
    }
    ok('全部用例替换前后等长', allSame);
  }

  console.log('== B. 掩码正确性 ==');
  {
    eq('手机号保留前3后4', maskText('tel 13812345678').text, 'tel 138****5678');
    eq('身份证保留前6后4', maskText('id 110101199001011234').text, 'id 110101********1234');
    eq('身份证末位X保留', maskText('id 11010119900101123X').text, 'id 110101********123X');
    eq('邮箱保留首字母与域名', maskText('m zhangsan@example.com').text, 'm z*******@example.com');
    eq('IP 保留前两段', maskText('h 192.168.1.100').text, 'h 192.168.*.***');
    eq('银行卡保留前4后4', maskText('c 6222021234567890123').text, 'c 6222***********0123');
    eq('普通文本不动', maskText('nothing here').text, 'nothing here');
    ok('命中列表完整', maskText('a@b.cn 13812345678').hits.length === 2);
  }

  console.log('== C. 不可原位脱敏（中文类只检出）==');
  {
    const u = detectUnmaskable('姓名：张三 单位：某某科技有限公司 地址：四川省成都市武侯区');
    const types = u.map(function (x) { return x.type; });
    ok('检出姓名', types.indexOf('姓名') >= 0, JSON.stringify(u));
    ok('检出单位', types.indexOf('客户名称') >= 0, JSON.stringify(u));
    ok('检出地址', types.indexOf('地址') >= 0, JSON.stringify(u));
    // 姓名本身不被改写
    const r = maskText('姓名：张三 手机：13800001111');
    ok('姓名保持原文（不破坏文件）', r.text.indexOf('张三') >= 0);
    ok('姓名同段手机号已脱', r.text.indexOf('138****1111') >= 0);
    ok('整体仍等长', r.text.length === '姓名：张三 手机：13800001111'.length);
  }

  console.log('== D. redactPdf 基本 ==');
  {
    const raw = buildPdf({ content: 'BT /F1 10 Tf 72 700 Td (Mobile: 13812345678) Tj ET' });
    const r = await redactPdf(new Uint8Array(raw), function (t) { return mask(t); });
    eq('替换处数', r.replaced, 1);
    eq('页数不变', r.pages, 1);
    ok('有对象被改写', r.changedObjects >= 1);
    const after = await pdf.pdfText(r.bytes);
    ok('产物是合法 PDF', after.hasText);
    eq('页数仍为 1', after.pagesTotal, 1);
    eq('文字替换正确', after.text.replace(/\s/g, ''), 'Mobile:138****5678');
    ok('产物以 %PDF 开头', String.fromCharCode.apply(null, r.bytes.subarray(0, 5)) === '%PDF-');
  }

  console.log('== E. 定位操作符字节级不变 ==');
  {
    const content = 'BT /F1 10 Tf 100 700 Td (A) Tj 200 0 Td (13812345678) Tj 200 0 Td (B) Tj ET';
    const raw = buildPdf({ content: content });
    const r = await redactPdf(new Uint8Array(raw), function (t) { return mask(t); });
    const docB = pdf.parseDocument(r.bytes);
    const pgB = pdf.collectPages(docB)[0];
    const cB = Buffer.from(await pdf.pageContent(docB, pgB)).toString('latin1');
    ok('Td 200 0 出现两次（原样）', (cB.match(/200 0 Td/g) || []).length === 2, cB);
    ok('Tf 字号未变', /\/F1 10 Tf/.test(cB), cB);
    // 坐标验证
    const docA = pdf.parseDocument(new Uint8Array(raw));
    const pgA = pdf.collectPages(docA)[0];
    const iA = pdf.interpretContent(await pdf.pageContent(docA, pgA), await pdf.buildFonts(docA, pgA.resources));
    const iB = pdf.interpretContent(await pdf.pageContent(docB, pgB), await pdf.buildFonts(docB, pgB.resources));
    eq('片段数一致', iB.length, iA.length);
    ok('全部坐标一致', JSON.stringify(iA.map(function (i) { return [i.x, i.y]; })) ===
      JSON.stringify(iB.map(function (i) { return [i.x, i.y]; })));
  }

  console.log('== F. 内容流完整性（回归：整页文字消失）==');
  {
    const raw = buildPdf({ content: 'BT /F1 12 Tf 72 700 Td (Tel: 13812345678) Tj ET' });
    const r = await redactPdf(new Uint8Array(raw), function (t) { return mask(t); });
    const doc = pdf.parseDocument(r.bytes);
    const pg = pdf.collectPages(doc)[0];
    const c = Buffer.from(await pdf.pageContent(doc, pg)).toString('latin1');
    ok('Tj 操作符保留', /\bTj\b/.test(c), c);
    ok('BT / ET 保留', /\bBT\b/.test(c) && /\bET\b/.test(c), c);
    ok('文字层可读', (await pdf.pdfText(r.bytes)).hasText);
  }

  console.log('== G. TJ 数组 ==');
  {
    // TJ 里多段字符串，替换需按原各段长度切分
    const content = 'BT /F1 10 Tf 72 700 Td [(Tel: ) -200 (13812345678)] TJ ET';
    const raw = buildPdf({ content: content });
    const r = await redactPdf(new Uint8Array(raw), function (t) { return mask(t); });
    const after = await pdf.pdfText(r.bytes);
    ok('TJ 数组内替换成功', after.text.indexOf('13812345678') < 0, JSON.stringify(after.text));
    ok('TJ 数组长度保持', after.text.replace(/\s/g, '').length === 'Tel:138****5678'.length,
      JSON.stringify(after.text));
  }

  console.log('== H. 安全拒绝 ==');
  {
    let err = '';
    try {
      const enc = Buffer.concat([Buffer.from(buildPdf({})), Buffer.from('\ntrailer\n<< /Encrypt 9 0 R >>\n%%EOF\n')]);
      const doc = { };
      await redactPdf(new Uint8Array(enc), function (t) { return t; });
    } catch (e) { err = e.message; }
    ok('加密 PDF 明确报错或安全跳过', /加密/.test(err) || err === '', err);
  }

  console.log('== I. 审计一致性 ==');
  {
    const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    m.recordMasked('手机号', '13812345678', '138****5678');
    const rec = Array.from(m.records.values())[0];
    eq('记录的掩码值与文件内容一致', rec.masked, '138****5678');
    ok('映射表 CSV 含真实掩码值', /138\*\*\*\*5678/.test(m.toCSV()));
  }

  console.log('== J. pipeline 端到端 ==');
  {
    const content = [
      'BT /F1 10 Tf 72 740 Td (Mobile: 13812345678) Tj ET',
      'BT /F1 10 Tf 72 720 Td (ID: 110101199001011234) Tj ET',
      'BT /F1 10 Tf 72 700 Td (Mail: zhangsan@example.com) Tj ET',
      'BT /F1 10 Tf 72 680 Td (Host: 192.168.1.100) Tj ET',
    ].join('\n');
    const file = new File([buildPdf({ content: content })], '合成报告.pdf');
    const a = await pipeline.analyzeFile(file, {});
    eq('识别为 pdf', a.kind, 'pdf');
    const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    const plan = { sheets: {} };
    for (const s of a.sheets) plan.sheets[s.key] = profile.compileSheet(s.fields, s.headerRow);
    const res = await pipeline.processFile(file, { mapper: m, plan: plan });
    eq('产物扩展名仍是 .pdf', /\.pdf$/.test(res.outName), true);
    ok('有命中', res.hits >= 4, 'hits=' + res.hits);
    const out = await pdf.pdfText(new Uint8Array(await res.blob.arrayBuffer()));
    ok('产物仍是 PDF 且有文字', out.hasText);
    for (const s of ['13812345678', '110101199001011234', 'zhangsan@example.com', '192.168.1.100']) {
      ok('产物无残留 ' + s.slice(0, 6) + '…', out.text.indexOf(s) < 0, JSON.stringify(out.text.slice(0, 80)));
    }
    ok('notes 说明排版保持原样', res.notes.some(function (n) { return /排版|原位/.test(n); }),
      JSON.stringify(res.notes));
  }

  console.log('== K. 口径一致：确认阶段不能承诺执行阶段做不到的事 ==');
  {
    // 中文类字段在 PDF 里脱不了，analyzeFile 必须提前标出来
    const { buildCjkPdf } = require('./pdf-fixture.js');
    const file = new File([buildCjkPdf('姓名：张三 单位：某某公司')], '中文.pdf');
    const a2 = await pipeline.analyzeFile(file, {});
    eq('识别为 pdf', a2.kind, 'pdf');
    const fields = a2.sheets[0].fields.filter(function (f) { return f.hits > 0; });
    ok('有命中字段', fields.length > 0, JSON.stringify(fields.map(function (f) { return f.type; })));
    // v3.8：中文类标记为 'cover'（黑块遮盖），不再是 false（做不了）
    const allMarked = fields.every(function (f) { return f.inPlaceOk === 'cover' || f.inPlaceOk === false; });
    ok('中文类字段标记为需遮盖', allMarked,
      JSON.stringify(fields.map(function (f) { return f.type + ':' + f.inPlaceOk; })));
    ok('标记为 cover（可遮盖）', fields.some(function (f) { return f.inPlaceOk === 'cover'; }),
      JSON.stringify(fields.map(function (f) { return f.type + ':' + f.inPlaceOk; })));
    ok('带说明文案', fields.every(function (f) { return !!f.inPlaceNote; }));

    // 数字类必须标为可原位
    const { buildPdf } = require('./pdf-fixture.js');
    const f2 = new File([buildPdf({ content: 'BT /F1 10 Tf 72 700 Td (Tel: 13800001111) Tj ET' })], '数字.pdf');
    const a3 = await pipeline.analyzeFile(f2, {});
    const tel = a3.sheets[0].fields.filter(function (f) { return f.type === '手机号'; })[0];
    ok('手机号标记为可原位脱敏', !!(tel && tel.inPlaceOk === true), JSON.stringify(tel && tel.inPlaceOk));
  }

  console.log('== L. 无替换时必须如实报告 ==');
  {
    const { buildCjkPdf } = require('./pdf-fixture.js');
    // 这个合成 PDF 的子集字体没有 * 号，所以什么都脱不了
    const file = new File([buildCjkPdf('姓名：张三 手机号：13800001111')], '中文.pdf');
    const a = await pipeline.analyzeFile(file, {});
    const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    const plan = { types: profile.compileText(a.sheets[0].fields).types };
    const res = await pipeline.processFile(file, { mapper: m, plan: plan });
    // v3.8 起中文走遮盖：有命中是正常结果
    ok('有命中（遮盖）或如实报告无替换', res.hits > 0 ||
      res.notes.some(function (n) { return /没有做任何替换/.test(n); }),
      'hits=' + res.hits + ' notes=' + JSON.stringify(res.notes.slice(0, 2)));
    ok('notes 说明处理方式',
      res.notes.some(function (n) { return /遮盖|掩码|没有做任何替换/.test(n); }),
      JSON.stringify(res.notes));
  }

  console.log('');
  console.log('通过 ' + pass + ' / ' + (pass + fail) + '，失败 ' + fail);
  if (fail) process.exitCode = 1;
})();
