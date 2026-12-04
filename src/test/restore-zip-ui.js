/**
 * restore-zip-ui.js —— 压缩包还原 · UI 全链路探针（v4.0.x）
 *
 * 走真实 UI：载入映射表 CSV → 拖入 zip → 点「开始还原」→ 拦截下载 → 解包逐成员比对。
 * 覆盖：目录结构保持、docx/xlsx/txt 各通道、嵌套 zip、图片原样、路径穿越成员被丢弃。
 *
 *   node test/restore-zip-ui.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { CTX, byId, FFile, onDownload } = require('./ui-stub.js');

const core = path.join(__dirname, '..', 'core');
const DZCore = {
  mapper: require(path.join(core, 'mapper.js')),
  text: require(path.join(core, 'text.js')),
  zip: require(path.join(core, 'zip.js')),
  docx: require(path.join(core, 'docx.js')),
};

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (detail ? '\n       ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 拦截下载：记录 (name, blob)
const got = [];
onDownload(function (name, blob) { got.push({ name, blob }); });

const ORG = '杭州宏远通信技术有限公司';
const PERSON = '张三';

(async function () {
  console.log('\n== 1. 脱敏一批文件并导出映射表 ==');
  const { Mapper } = DZCore.mapper;
  const { processText } = DZCore.text;
  const m = new Mapper();
  const maskedTxt = processText('单位：' + ORG + '；经办人：' + PERSON, m, {});
  const csv = m.toCSV();
  ok(/处理参数/.test(csv), '映射表含「处理参数」行');
  const maskedOrg = m.records.get(Mapper.key('客户名称', ORG)).masked;
  const maskedPerson = m.records.get(Mapper.key('姓名', PERSON)).masked;

  // docx：先 build 原文，再用脱敏 mapper 跑 processDocx 得到脱敏产物
  const docxOrig = await DZCore.docx.buildDocx(['走访单位：' + ORG, '经办人：' + PERSON]);
  const docxMasked = (await DZCore.docx.processDocx(docxOrig, m)).bytes;
  // xlsx：最小 OOXML，内联字符串
  const sheet = (a, b) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>' + a + '</t></is></c><c r="B1" t="inlineStr"><is><t>' + b + '</t></is></c></row></sheetData></worksheet>';
  async function mkXlsx(a, b) {
    return DZCore.zip.createZip([
      { name: '[Content_Types].xml', data: new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>') },
      { name: '_rels/.rels', data: new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>') },
      { name: 'xl/workbook.xml', data: new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>') },
      { name: 'xl/worksheets/sheet1.xml', data: new TextEncoder().encode(sheet(a, b)) },
    ]);
  }

  console.log('\n== 2. 构造脱敏后的压缩包 ==');
  const innerZip = await DZCore.zip.createZip([
    { name: 'nested/inner.txt', data: new TextEncoder().encode('经办人：' + maskedPerson + '\n单位：' + maskedOrg) },
  ]);
  const zipBytes = await DZCore.zip.createZip([
    { name: '资料/a.txt', data: new TextEncoder().encode(maskedTxt) },
    { name: '资料/b.docx', data: docxMasked },
    { name: '资料/c.xlsx', data: await mkXlsx(maskedOrg, maskedPerson) },
    { name: '图片/logo.png', data: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) },
    { name: '../evil.txt', data: new TextEncoder().encode('穿越') },
    { name: 'nested.zip', data: innerZip },
  ]);

  console.log('\n== 3. 载入映射表 ==');
  const mapPicker = byId.mapPicker;
  mapPicker.files = [new FFile([csv], '映射表.csv', { type: 'text/csv' })];
  mapPicker._l.change({ target: mapPicker });
  await sleep(300);
  ok(!byId.mapInfo.hidden, '映射表信息已显示');

  console.log('\n== 4. 拖入压缩包 ==');
  const filePicker = byId.filePicker;
  filePicker.files = [new FFile([zipBytes], '资料包.zip', { type: 'application/zip' })];
  filePicker._l.change({ target: filePicker });
  await sleep(300);
  ok(byId.restoreList.children.length === 1, '还原列表 1 项');
  ok(!byId.btnRestore.disabled, '「开始还原」可点');

  console.log('\n== 5. 还原 ==');
  byId.btnRestore._l.click();
  await sleep(2500);
  ok(got.length === 0, '尚未触发下载（需点「下载」）');
  ok(!byId.restoreReport.hidden, '还原报告已显示');
  const dlBtn = byId.restoreDetail.querySelector('button.mini');
  ok(!!dlBtn, '有「下载」按钮');
  dlBtn._l.click();
  await sleep(300);
  ok(got.length === 1 && /_已还原\.zip$/.test(got[0].name), '下载文件名 ' + (got[0] && got[0].name));

  console.log('\n== 6. 解包校验产物 ==');
  const outBytes = new Uint8Array(await got[0].blob.arrayBuffer());
  const back = await DZCore.zip.unzip(outBytes);
  const names = Array.from(back.keys()).sort();
  ok(!names.some(n => /^\.\.|^\/|evil/.test(n)), '路径穿越成员已丢弃');
  eq(names.filter(n => !/[\\/]$/.test(n)).sort().join('|'),
    'nested.zip|图片/logo.png|资料/a_已还原.txt|资料/b_已还原.docx|资料/c_已还原.xlsx', '目录结构保持，成员名带 _已还原');

  const aTxt = new TextDecoder().decode(back.get('资料/a_已还原.txt'));
  ok(aTxt.includes(ORG) && aTxt.includes(PERSON), 'a.txt 还原 → ' + aTxt);

  const dTxt = await DZCore.docx.docxText(back.get('资料/b_已还原.docx'));
  ok(dTxt.text.includes(ORG) && dTxt.text.includes(PERSON), 'b.docx 还原 → ' + dTxt.text.replace(/\n/g, ' / '));

  const xFiles = await DZCore.zip.unzip(back.get('资料/c_已还原.xlsx'));
  const xXml = new TextDecoder().decode(xFiles.get('xl/worksheets/sheet1.xml'));
  ok(xXml.includes(ORG) && xXml.includes(PERSON), 'c.xlsx 还原');

  const png = back.get('图片/logo.png');
  ok(Array.from(png).join(',') === '137,80,78,71,1,2,3', 'png 字节级原样');

  const innerBack = await DZCore.zip.unzip(back.get('nested.zip'));
  const innerTxt = new TextDecoder().decode(innerBack.get('nested/inner_已还原.txt'));
  ok(innerTxt.includes(ORG) && innerTxt.includes(PERSON), '嵌套 zip 还原 → ' + innerTxt.replace(/\n/g, ' / '));

  const meta = byId.restoreDetail.querySelector('.rs-row-meta').textContent;
  ok(/压缩包 \d+ 个成员/.test(meta), '报告显示成员数 → ' + meta);
  ok(/未处理/.test(meta), '报告提示未处理成员数');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

function eq(a, b, name) { ok(a === b, name, '期望 ' + JSON.stringify(b) + '\n       实际 ' + JSON.stringify(a)); }
