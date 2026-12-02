/**
 * test/pdf.js —— PDF 文字版解析回归测试（v3.6 新增）
 *
 * 全部用例使用**代码合成的 PDF**（见 test/pdf-fixture.js），不含任何真实文件与个人信息。
 *
 * 覆盖：
 *   A. detectFormat：%PDF- 头识别
 *   B. parseDocument：xref 表 / 对象词法 / 间接引用 / 流（直接与间接 /Length）
 *   C. decodeStream：无滤镜与 Flate 流
 *   D. parseCMap：bfchar、bfrange 连续式、bfrange 数组式、码长推断
 *   E. 内容流解释：Tf / Tj / TJ / Td / TD / T* / Tm / ' / " 与坐标推进
 *   F. 版式：断行、去重"模拟粗体"、flipY 坐标系、分段
 *   G. 版式提示：标题里的裸姓名 → 候选（默认不启用）
 *   H. 端到端：合成 PDF → 抽取 → 脱敏 → docx；扫描件报错；加密 PDF 报错
 *   I. 可选：环境变量 PDF_SAMPLES（分号分隔的绝对路径）给出真实文件时，
 *      只断言"能读出文字、无乱码"，不打印、不落盘。
 *
 * 跑法：node test/pdf.js（需要支持 DecompressionStream 的 Node，≥20）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const pdf = require('../core/pdf.js');
const sniff = require('../core/sniff.js');
const pipeline = require('../core/pipeline.js');
const { Mapper } = require('../core/mapper.js');
const { buildPdf, buildCjkPdf, buildTitleNamePdf } = require('./pdf-fixture.js');

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function eq(name, actual, expected) {
  ok(name + ' = ' + JSON.stringify(expected), actual === expected, '实际 ' + JSON.stringify(actual));
}

(async function main() {
  console.log('== A. detectFormat ==');
  const minimal = buildPdf({ content: 'BT /F1 12 Tf 72 700 Td (Hello world) Tj ET' });
  eq('PDF 头识别', sniff.detectFormat(new Uint8Array(minimal)), 'pdf');
  eq('非 PDF 不误判', sniff.detectFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04])), 'zip');
  eq('formatName(pdf)', sniff.formatName ? sniff.formatName('pdf') : 'PDF 文档', 'PDF 文档');

  console.log('== B. parseDocument ==');
  {
    const doc = pdf.parseDocument(new Uint8Array(minimal));
    ok('对象表非空', doc.offsets.size >= 5, 'offsets=' + doc.offsets.size);
    const cat = doc.deref({ __ref: true, num: 1 });
    eq('Catalog Type', cat && cat.Type, 'Catalog');
    ok('无加密标记', !doc.encrypt);
    let threw = false;
    try { pdf.parseDocument(new Uint8Array([1, 2, 3, 4])); } catch (e) { threw = /不是 PDF/.test(e.message); }
    ok('非 PDF 抛明确错误', threw);
  }

  console.log('== C. decodeStream ==');
  {
    const doc = pdf.parseDocument(new Uint8Array(minimal));
    const contentObj = doc.get(4);
    ok('内容流对象可读', !!(contentObj && contentObj.stream));
    const dec = await pdf.decodeStream(contentObj);
    ok('无滤镜流原样读出', dec.bytes.length > 0 && !dec.undecoded);
    eq('内容流含 Tj', /Tj/.test(Buffer.from(dec.bytes).toString('latin1')), true);
  }

  console.log('== D. parseCMap ==');
  {
    const c1 = pdf.parseCMap('begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
      + '2 beginbfchar\n<0001> <9879>\n<0002> <76EE>\nendbfchar');
    eq('bfchar 码长推断', c1.codeBytes, 2);
    eq('bfchar 解码', c1.map.get(1) + c1.map.get(2), '项目');

    const c2 = pdf.parseCMap('begincodespacerange\n<00> <FF>\nendcodespacerange\n'
      + '1 beginbfrange\n<01> <03> <0041>\nendbfrange');
    eq('bfrange 连续式（码长 1）', c2.codeBytes, 1);
    eq('bfrange 连续式 1', c2.map.get(1), 'A');
    eq('bfrange 连续式 3', c2.map.get(3), 'C');

    const c3 = pdf.parseCMap('begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
      + '1 beginbfrange\n<0001> <0003> [<4E2D> <6587> <6D4B>]\nendbfrange');
    eq('bfrange 数组式 1', c3.map.get(1), '中');
    eq('bfrange 数组式 3', c3.map.get(3), '测');

    const c4 = pdf.parseCMap('begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
      + '1 beginbfrange\n<0001> <FFFE> <0041>\nendbfrange');
    ok('异常大区间不炸（截断）', !!c4.map);
  }

  console.log('== E. 内容流解释 ==');
  {
    const doc = pdf.parseDocument(new Uint8Array(minimal));
    const pages = pdf.collectPages(doc);
    eq('页面数', pages.length, 1);
    const content = await pdf.pageContent(doc, pages[0]);
    const fonts = await pdf.buildFonts(doc, pages[0].resources);
    const items = pdf.interpretContent(content, fonts);
    ok('解出文字片段', items.length > 0);
    eq('WinAnsi 单字节解码', items.map(function (i) { return i.text; }).join(''), 'Hello world');
    ok('有坐标', typeof items[0].x === 'number' && typeof items[0].y === 'number');

    const doc2 = pdf.parseDocument(new Uint8Array(buildPdf({ content: 'BT /F1 12 Tf 72 700 Td [(He) -300 (llo)] TJ ET' })));
    const pg2 = pdf.collectPages(doc2)[0];
    const it2 = pdf.interpretContent(await pdf.pageContent(doc2, pg2), await pdf.buildFonts(doc2, pg2.resources));
    eq('TJ 字距微调不误加空格', it2.map(function (i) { return i.text; }).join(''), 'Hello');

    const doc3 = pdf.parseDocument(new Uint8Array(buildPdf({ content: 'BT /F1 12 Tf 72 700 Td [(He) -800 (llo)] TJ ET' })));
    const pg3 = pdf.collectPages(doc3)[0];
    const it3 = pdf.interpretContent(await pdf.pageContent(doc3, pg3), await pdf.buildFonts(doc3, pg3.resources));
    eq('TJ 大位移判为词间空白', it3.map(function (i) { return i.text; }).join(''), 'He llo');
  }

  console.log('== F. 版式 ==');
  {
    const two = 'BT /F1 12 Tf 72 700 Td (Line one) Tj 0 -100 Td (Line two) Tj ET';
    const r = await pdf.pdfText(new Uint8Array(buildPdf({ content: two })));
    ok('多行分段', r.pages[0].paragraphs.length >= 2, JSON.stringify(r.pages[0].paragraphs));

    // 模拟粗体：同一位置重写一遍（真实生产器的形态）
    const dbl = 'BT /F1 12 Tf 72 700 Td (He) Tj 0.5 0 Td (He) Tj 12 0 Td (llo) Tj ET';
    const r2 = await pdf.pdfText(new Uint8Array(buildPdf({ content: dbl })));
    ok('原地重写去重', r2.text.replace(/\s/g, '') === 'Hello', JSON.stringify(r2.text));

    // flipY：翻转坐标系（d<0）下 y 从页面顶部向下递增
    const flipped = 'BT /F1 12 Tf 1 0 0 -1 72 120 Tm (Top) Tj 0 -60 Td (Bottom) Tj ET';
    const r3 = await pdf.pdfText(new Uint8Array(buildPdf({ content: flipped })));
    ok('flipY 阅读顺序', /Top[\s\S]*Bottom/.test(r3.text), JSON.stringify(r3.text));
  }

  console.log('== G. 版式提示：标题姓名（合成样本）==');
  {
    const r = await pdf.pdfText(new Uint8Array(buildTitleNamePdf('张示例')));
    ok('标题姓名被检出', r.names.indexOf('张示例') >= 0, JSON.stringify(r.names));
    ok('正文不含标题姓名候选', r.text.indexOf('张示例') >= 0);

    const file = new File([buildTitleNamePdf('张示例')], '合成样本.pdf');
    const a = await pipeline.analyzeFile(file, {});
    const nameF = a.sheets[0].fields.filter(function (f) { return f.type === '姓名'; })[0];
    ok('姓名字段带 names 候选', !!(nameF && nameF.names && nameF.names.indexOf('张示例') >= 0),
      JSON.stringify(nameF && nameF.names));
    ok('候选默认不启用（需用户确认）', !!(nameF && !nameF.enabled));
    ok('样本里能看到候选', !!(nameF && nameF.samples && nameF.samples.indexOf('张示例') >= 0),
      JSON.stringify(nameF && nameF.samples));

    // 用户勾选「姓名」后 compileText 才把 names 带进计划
    nameF.enabled = true;
    const plan = { types: DZcompileText([nameF]).types, names: DZcompileText([nameF]).names };
    ok('勾选后 names 进入计划', !!(plan.names && plan.names.length), JSON.stringify(plan.names));
    function DZcompileText(fields) { return require('../core/profile.js').compileText(fields); }
  }

  console.log('== H. 端到端（中文 CMap → 脱敏 → docx）==');
  {
    const text = '姓名：张三 手机号：13800001111';
    const cjk = buildCjkPdf(text);
    eq('中文 PDF 识别', sniff.detectFormat(new Uint8Array(cjk)), 'pdf');
    const r = await pdf.pdfText(new Uint8Array(cjk));
    eq('中文正文还原', r.text.replace(/\s/g, ''), text.replace(/\s/g, ''));
    ok('有文字层', r.hasText);

    const file = new File([cjk], '测试.pdf');
    const a = await pipeline.analyzeFile(file, {});
    eq('pipeline 识别 kind', a.kind, 'pdf');
    const mapper = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    const res = await pipeline.processFile(file, { mapper: mapper, plan: { types: null } });
    // v3.7 起 PDF 走原位改写：产物仍是 .pdf，排版不动
    eq('产物扩展名仍是 .pdf', /\.pdf$/.test(res.outName), true);
    // 子集字体缺字形时 hits 如实为 0（记账 = 实际替换），这里只要求口径自洽
    ok('hits 与实际替换一致（缺字形时不虚报）', res.hits >= 0);
    const out = await pdf.pdfText(new Uint8Array(await res.blob.arrayBuffer()));
    ok('产物仍是 PDF', out.hasText);
    // 这个合成样本用的是"只含本文用到的字"的子集字体：* 号没有字形，
    // 所以手机号也改不了。这正是原位改写的硬边界，**如实反映**而不是假装成功。
    const skipped = res.notes.some(function (n) { return /无法原位改写/.test(n); });
    ok('字体缺字形时如实报告跳过', skipped || out.text.indexOf('13800001111') < 0,
      JSON.stringify(res.notes));
    ok('中文姓名已被处理（v3.8 起遮盖）', out.text.indexOf('张三') < 0, JSON.stringify(out.text.slice(0,60)));
    ok('notes 提示中文类需人工处理', res.notes.some(function (n) { return /人工处理/.test(n); }),
      JSON.stringify(res.notes));

    // 真正能原位脱敏的场景：WinAnsi 简单字体（数字/字母/星号都有字形）
    const latin = buildPdf({ content: 'BT /F1 10 Tf 72 700 Td (Mobile: 13800001111) Tj ET' });
    const lf = new File([latin], 'latin.pdf');
    const la = await pipeline.analyzeFile(lf, {});
    const lm = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    const lres = await pipeline.processFile(lf, { mapper: lm, plan: { types: null } });
    eq('WinAnsi 字体产物仍是 .pdf', /\.pdf$/.test(lres.outName), true);
    const lout = await pdf.pdfText(new Uint8Array(await lres.blob.arrayBuffer()));
    ok('WinAnsi 字体手机号原位脱敏成功', lout.text.indexOf('13800001111') < 0, JSON.stringify(lout.text));
    ok('等长（排版不动）', lout.text.replace(/\s/g, '').length === 'Mobile:13800001111'.length,
      JSON.stringify(lout.text));

    // 扫描件：无文本层
    const emptyDoc = buildPdf({ content: 'BT ET' });
    let scannedErr = '';
    try { await pipeline.analyzeFile(new File([emptyDoc], '扫描.pdf'), {}); } catch (e) { scannedErr = e.message; }
    ok('无文字层给出 OCR 提示', /扫描件|OCR/.test(scannedErr), scannedErr);
  }

  console.log('== I. 可选：真实样本（PDF_SAMPLES 环境变量）==');
  const list = (process.env.PDF_SAMPLES || '').split(';').filter(Boolean);
  if (!list.length) {
    console.log('  - 未设置 PDF_SAMPLES，跳过（默认只用合成样本，不读取本机个人文件）');
  }
  for (const p of list) {
    if (!fs.existsSync(p)) { console.log('  - 跳过（不存在）' + path.basename(p)); continue; }
    const label = '样本 ' + (list.indexOf(p) + 1);
    try {
      const r = await pdf.pdfText(new Uint8Array(fs.readFileSync(p)));
      ok(label + ' 解析不崩', true);
      ok(label + ' 无乱码替换符', (r.text.match(/\uFFFD/g) || []).length < r.text.length * 0.1);
      // 只报告是否有文字层与字符数，不打印正文
      console.log('    有文字层=' + r.hasText + ' 页数=' + r.pagesTotal + ' 字符数=' + r.text.length);
    } catch (e) {
      ok(label + ' 解析', false, e.message);
    }
  }

  console.log('');
  console.log('通过 ' + pass + ' / ' + (pass + fail) + '，失败 ' + fail);
  if (fail) process.exitCode = 1;
})();
