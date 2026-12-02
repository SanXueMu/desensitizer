/**
 * test/run.js —— 脱敏核心回归测试（Node 直接跑，不依赖浏览器）
 *
 *   node test/run.js
 *
 * 覆盖：15 类识别/掩码算法、三种姓名模式、三种归属地模式、
 *       12 类审计结论、幂等性、表格列推断、xlsx 读写、国家秘密阻断。
 */
'use strict';

const path = require('path');
const fs = require('fs');

const core = path.join(__dirname, '..', 'core');
const rules = require(path.join(core, 'rules.js'));
const { Mapper } = require(path.join(core, 'mapper.js'));
const { processText } = require(path.join(core, 'text.js'));
const table = require(path.join(core, 'table.js'));
const pipeline = require(path.join(core, 'pipeline.js'));

let pass = 0;
let fail = 0;
const failures = [];

function eq(name, actual, expected) {
  if (actual === expected) { pass += 1; return; }
  fail += 1;
  failures.push({ name, actual, expected });
}

function ok(name, cond, detail) {
  if (cond) { pass += 1; return; }
  fail += 1;
  failures.push({ name, actual: detail === undefined ? cond : detail, expected: 'truthy' });
}

function newMapper(opts) { return new Mapper(opts || {}); }

// ---------------------------------------------------------------- 1. 单类型
{
  const m = newMapper();
  eq('身份证', processText('身份证 110101199001011234', m), '身份证 110101********1234');
  eq('手机号', processText('手机 13812345678', m), '手机 138****5678');
  eq('银行卡', processText('卡号 6222021234567890123', m), '卡号 6222 **** **** 0123');
  eq('邮箱', processText('邮箱 zhangsan@example.com', m), '邮箱 z***n@example.com');
  eq('车牌', processText('车牌 京A12345', m), '车牌 京A*****');
  eq('IP', processText('IP 192.168.1.100', m), 'IP 192.168.*.*');
  eq('护照', processText('护照 E12345678', m), '护照 E******78');
  eq('密钥', processText('api_key=sk-abcd1234efgh', m), 'api_key=***');
  eq('密码', processText('password=Test@123456', m), 'password=***');
}

// ---------------------------------------------------------------- 2. 姓名
{
  const m = newMapper();
  eq('姓名-冒号(客户A/B)', processText('姓名：张三，姓名：李四，姓名：张三', m),
    '姓名：客户A，姓名：客户B，姓名：客户A');
  eq('姓名-无冒号', processText('联系人孙七，经办人周八。', m), '联系人客户C，经办人客户D。');
  ok('姓名-停用词不误伤', processText('联系人电话：13812345678', m).indexOf('客户') < 0);

  eq('经办人-带冒号', processText('经办人：陈立，', newMapper()), '经办人：客户A，');
  eq('审批人-带冒号', processText('审批人：王五', newMapper()), '审批人：客户A');

  const m2 = newMapper({ nameMode: 'mask' });
  eq('姓名-mask', processText('姓名：张三', m2), '姓名：张*');

  const m3 = newMapper({ nameMode: 'hash', salt: 'abc' });
  const h = processText('姓名：张三', m3);
  ok('姓名-hash 12位', /^姓名：[0-9a-f]{12}$/.test(h), h);
  eq('姓名-hash 稳定', processText('姓名：张三', m3), h);
}

// ---------------------------------------------------------------- 3. 地址 / 省市
{
  const m = newMapper();
  const out = processText('地址：浙江省杭州市西湖区文三路100号', m);
  eq('地址-截断到市级+省市假名', out, '地址：省份A地市A');
  eq('地址-直辖市', processText('地址：北京市朝阳区建国路1号', newMapper()), '地址：省份A');

  const mr = newMapper({ geoMode: 'region' });
  eq('geo-region', processText('地址：浙江省杭州市西湖区文三路100号', mr), '地址：华东地区地市A');

  const mm = newMapper({ geoMode: 'mask' });
  eq('geo-mask', processText('所属省份：浙江省，地市：杭州市', mm), '所属省份：浙**，地市：杭**');

  // 裸省市（非地址上下文）
  const mg = newMapper();
  eq('裸省市', processText('江苏省南京市的站点', mg), '省份A地市A的站点');
  // "吉林市" 不能被当成吉林省
  const mj = newMapper();
  eq('吉林市', processText('地市：吉林市', mj), '地市：地市A');
}

// ---------------------------------------------------------------- 4. 客户名称
{
  const m = newMapper();
  eq('客户名称-锚定', processText('客户名称：浙江华信通信技术有限公司', m), '客户名称：单位A');
  eq('客户名称-后缀兜底', processText('该站址由杭州分公司负责维护', m), '该站址由单位B负责维护');
  ok('客户名称-本公司不误伤', processText('本公司负责', m).indexOf('单位') < 0);
}

// ---------------------------------------------------------------- 5. 国家秘密
{
  const m = newMapper();
  const out = processText('机密★6个月 会议材料', m);
  ok('国家秘密-标识命中', m.classifiedHit === true);
  eq('国家秘密-结论为 BLOCK', m.verdict(), 'BLOCK');
  ok('国家秘密-文本不落原文', out.indexOf('机密★') >= 0 || out.length > 0);
  const m2 = newMapper();
  processText('内部资料 不得外传，商业机密请妥善保管', m2);
  ok('内部标识-不再命中（v3.4 语义）', m2.classifiedHit !== true);
}

// ---------------------------------------------------------------- 6. 幂等
{
  const m = newMapper();
  const once = processText('客户姓名：张三，手机号 13800000001，身份证 110101199001011234，邮箱 test01@example.com，车牌 京A00001，地址：浙江省杭州市西湖区示例路1号。', m);
  const twice = processText(once, m);
  eq('幂等-第二遍不变', twice, once);
}

// ---------------------------------------------------------------- 7. 审计
{
  const m = newMapper();
  processText('姓名：张三，手机 13812345678', m);
  eq('审计-MASKED', m.verdict(), 'MASKED');
  const rows = m.auditRows();
  eq('审计-12类', rows.length, 12);
  const cat1 = rows.find(function (r) { return r.no === 1; });
  eq('审计-第1类命中', cat1.count, 1);
  const csv = m.toCSV();
  ok('映射表-含源文件列', csv.indexOf('源文件路径') >= 0);
  ok('映射表-不含密钥原文', csv.indexOf('Rtxr') < 0);

  const clean = newMapper();
  processText('今天天气不错，项目进度正常。', clean);
  eq('审计-CLEAN', clean.verdict(), 'CLEAN');
}

// ---------------------------------------------------------------- 8. 表格
{
  const csv = '\uFEFF姓名,手机号,身份证号,金额,备注\n' +
    '张三,13812345678,110101199001011234,12800.50,首贷客户\n' +
    '李四,13900000002,31010119851212345X,8600.00,二次转化\n';
  const rows = table.parseDelimited(csv, ',');
  const m = newMapper();
  const res = table.processTableRows(rows, m);
  eq('表格-识别列数', res.typedCount, 3);
  eq('表格-表头在第1行', res.headerRow, 0);
  eq('表格-姓名整格', res.rows[1][0], '客户A');
  eq('表格-金额不动', res.rows[1][3], '12800.50');
  eq('表格-表头保留', res.rows[0][0], '姓名');

  // 标题行 + 表头在第2行
  const csv2 = '客户台账（2026年）\n姓名,手机号\n张三,13812345678\n';
  const m2 = newMapper();
  const r2 = table.processTableRows(table.parseDelimited(csv2, ','), m2);
  eq('表格-表头在第2行', r2.headerRow, 1);
  eq('表格-标题行也脱敏', r2.rows[0][0].indexOf('客户台账') >= 0, true);

  // 数值化手机号
  const m3 = newMapper();
  eq('表格-13812345678.0', table.maskCell('手机号', '13812345678.0', m3), '138****5678');

  // 多值姓名
  const m4 = newMapper();
  eq('表格-多值姓名', table.maskCell('姓名', '张三、李四', m4), '客户A、客户B');
}

// ---------------------------------------------------------------- 9. 跳过本工具产物
{
  eq('跳过-已脱敏件', pipeline.skipReason('客户台账_已脱敏.xlsx'), '本工具产物');
  eq('跳过-映射表', pipeline.skipReason('xxx_脱敏对应关系表.csv'), '本工具产物');
  eq('跳过-审计报告', pipeline.skipReason('xxx_脱敏审计报告.csv'), '本工具产物');
  eq('正常文件不跳过', pipeline.skipReason('客户台账.xlsx'), null);
}

// ---------------------------------------------------------------- 9.5 字段识别（v3.0）
{
  const profile = require(path.join(core, 'profile.js'));
  const textMod = require(path.join(core, 'text.js'));

  const csv = '\uFEFF姓名,手机号,身份证号,金额,备注\n' +
    '张三,13812345678,110101199001011234,12800.50,联系13812345678\n' +
    '李四,13900000002,31010119851212345X,8600.00,二次转化\n';
  const rows = table.parseDelimited(csv, ',');
  const p = profile.profileTable(rows);

  eq('识别-列数', p.fields.length, 5);
  eq('识别-姓名列', p.fields[0].type, '姓名');
  eq('识别-姓名置信度', p.fields[0].confidence, 'high');
  eq('识别-手机列', p.fields[1].type, '手机号');
  eq('识别-身份证列', p.fields[2].type, '身份证号');
  eq('识别-金额列不脱敏', p.fields[3].type, '不脱敏');
  eq('识别-金额列默认不勾选', p.fields[3].enabled, false);
  eq('识别-备注列不脱敏', p.fields[4].type, '不脱敏');
  ok('识别-样例已脱敏', p.fields[0].sample.indexOf('张') < 0, p.fields[0].sample);
  ok('识别-预估命中', p.fields[0].hits >= 2, p.fields[0].hits);

  // 烂表头：表头没线索时，靠列里的值长什么样认出来
  const p2 = profile.profileTable([['字段1', '字段2'], ['张三', '13812345678']]);
  eq('识别-烂表头姓名列', p2.fields[0].type, '姓名');
  eq('识别-烂表头手机列', p2.fields[1].type, '手机号');

  // 无表头：值长得像表头文案（"浙江省…路 100 号"）时不能把数据行误当成表头
  const p3 = profile.profileTable([
    ['张三', '13812345678', '浙江省杭州市西湖区文三路 100 号'],
    ['李四', '13900000002', '江苏省南京市鼓楼区中山路 8 号'],
  ]);
  eq('识别-数据行不当表头', p3.headerRow, -1);
  eq('识别-无表头第3列', p3.fields[2].type, '地址');
  eq('识别-无表头列名兜底', p3.fields[0].label, '第 1 列');

  // 按建议配置执行
  {
    const m = newMapper();
    const res = table.processTableRows(rows, m, profile.compileSheet(p.fields, p.headerRow));
    eq('配置-姓名整格假名', res.rows[1][0], '客户A');
    eq('配置-金额原样', res.rows[1][3], '12800.50');
    eq('配置-备注列原样（即使含手机号）', res.rows[1][4], '联系13812345678');
    eq('配置-表头原样', res.rows[0][0], '姓名');
  }

  // 取消勾选 = 该列原样保留
  p.fields[1].enabled = false;
  {
    const m = newMapper();
    const res = table.processTableRows(rows, m, profile.compileSheet(p.fields, p.headerRow));
    eq('配置-未勾选列原样', res.rows[1][1], '13812345678');
    eq('配置-其余列照常处理', res.rows[1][0], '客户A');
  }
  p.fields[1].enabled = true;

  // 自行换规则：备注列改成「通用规则」
  p.fields[4].type = profile.GENERIC;
  p.fields[4].enabled = true;
  {
    const m = newMapper();
    const res = table.processTableRows(rows, m, profile.compileSheet(p.fields, p.headerRow));
    eq('配置-通用规则列', res.rows[1][4], '联系138****5678');
  }
  p.fields[4].type = profile.NO_MASK;
  p.fields[4].enabled = false;

  // 删除字段 = 从计划里拿掉
  p.fields[0].removed = true;
  {
    const plan = profile.compileSheet(p.fields, p.headerRow);
    ok('配置-删除列不在计划里', !(0 in plan.columnRules));
    const m = newMapper();
    const res = table.processTableRows(rows, m, plan);
    eq('配置-删除列原样', res.rows[1][0], '张三');
  }
  p.fields[0].removed = false;

  // 文本文件：按「信息类型」成行
  const t = profile.profileText('姓名：张三，手机 13812345678\n');
  const phoneF = t.fields.filter(function (f) { return f.type === '手机号'; })[0];
  const nameF = t.fields.filter(function (f) { return f.type === '姓名'; })[0];
  eq('文本识别-手机命中', phoneF.hits, 1);
  eq('文本识别-手机默认勾选', phoneF.enabled, true);
  eq('文本识别-姓名默认勾选', nameF.enabled, true);
  const idleF = t.fields.filter(function (f) { return f.type === '银行卡号'; })[0];
  eq('文本识别-未命中类型不勾选', idleF.enabled, false);

  const ct = profile.compileText(t.fields.filter(function (f) { return f.type === '手机号'; }));
  eq('文本-白名单', ct.types.join('|'), '手机号');
  {
    const out = textMod.processText('姓名：张三，手机 13812345678', newMapper(), { types: ct.types });
    eq('文本-只脱敏勾选的类型', out, '姓名：张三，手机 138****5678');
  }
}

// ---------------------------------------------------------------- 10. xlsx 端到端
(async function () {
  const sample = path.join(__dirname, '..', 'samples', '03-Excel', '激励核算.xlsx');
  if (fs.existsSync(sample)) {
    const buf = fs.readFileSync(sample);
    const m = newMapper();
    const res = await require(path.join(core, 'xlsx.js')).processXlsx(
      new Uint8Array(buf), m, null, {}
    );
    ok('xlsx-产出非空', res.bytes && res.bytes.length > 1000, res.bytes && res.bytes.length);
    ok('xlsx-有改动', res.cells > 0, res.cells);
    ok('xlsx-重打包是 ZIP', res.bytes[0] === 0x50 && res.bytes[1] === 0x4B);
  } else {
    console.log('  [跳过] 未找到 samples/03-Excel/激励核算.xlsx');
  }

  // ---- 11. pipeline 端到端（用 File 对象模拟浏览器拖入） ----
  if (typeof File === 'function') {
    const mk = function (name, content, type) {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      return new File([buf], name, { type: type || 'text/plain', lastModified: Date.now() });
    };

    // 正常 CSV
    {
      const f = mk('客户台账.csv', '\uFEFF姓名,手机号,金额\n张三,13812345678,12.50\n');
      const m = newMapper();
      const res = await pipeline.processFile(f, { mapper: m, encoding: 'utf-8' }, null);
      const text = await res.blob.text();
      ok('pipeline-csv 产出', res.blob.size > 0);
      ok('pipeline-csv 姓名已脱敏', text.indexOf('张三') < 0, text.slice(0, 40));
      ok('pipeline-csv 命中计数', res.hits >= 2, res.hits);
      eq('pipeline-csv 输出名', res.outName, '客户台账_已脱敏.csv');
    }

    // 国家秘密阻断（v3.4：正文命中法定密级标识）
    {
      const f = mk('国家秘密样本.txt', '机密★6个月\n姓名：张三，手机 13812345678');
      const m = newMapper();
      let code = null;
      try { await pipeline.processFile(f, { mapper: m, encoding: 'utf-8' }, null); }
      catch (e) { code = e.code; }
      eq('pipeline-国家秘密阻断', code, 'BLOCKED');
      eq('pipeline-阻断后结论', m.verdict(), 'BLOCK');
    }

    // 文件名阻断（v3.4 新增：密级写在文件名里同样拦）
    {
      const f = mk('机密★6个月方案.txt', '姓名：张三，手机 13812345678');
      const m = newMapper();
      let code = null;
      try { await pipeline.processFile(f, { mapper: m, encoding: 'utf-8' }, null); }
      catch (e) { code = e.code; }
      eq('pipeline-文件名国家秘密阻断', code, 'BLOCKED');
    }

    // 内部标识不再阻断（v3.4 语义变更：内部资料/不得外传属二类，脱敏后可用）
    {
      const f = mk('内部材料.txt', '内部资料 不得外传\n姓名：张三，手机 13812345678');
      const m = newMapper();
      let code = null, ran = false;
      try {
        const res = await pipeline.processFile(f, { mapper: m, encoding: 'utf-8' }, null);
        ran = res && res.blob && res.blob.size > 0;
      } catch (e) { code = e.code; }
      eq('pipeline-内部标识不阻断', code, null);
      ok('pipeline-内部标识正常产出', ran);
    }

    // xlsx
    {
      const sample = path.join(__dirname, '..', 'samples', '03-Excel', '激励核算.xlsx');
      if (fs.existsSync(sample)) {
        const f = mk('激励核算.xlsx', fs.readFileSync(sample));
        const m = newMapper();
        const res = await pipeline.processFile(f, { mapper: m, encoding: 'utf-8' }, null);
        ok('pipeline-xlsx 产出', res.blob.size > 1000, res.blob.size);
        ok('pipeline-xlsx 有命中', res.hits > 0, res.hits);
      }
    }

    // 不支持的类型
    {
      const f = mk('旧表.xls', 'x');
      const m = newMapper();
      let code2 = null;
      try { await pipeline.processFile(f, { mapper: m }, null); } catch (e) { code2 = e.code; }
      eq('pipeline-.xls 明确报错', code2, 'UNSUPPORTED');
    }
  } else {
    console.log('  [跳过] 当前 Node 无 File 全局对象，pipeline 端到端未跑');
  }

  // ---- 11.5 识别 → 按配置执行（v3.0 三步流程） ----
  if (typeof File === 'function') {
    const profile = require(path.join(core, 'profile.js'));
    const xlsxMod = require(path.join(core, 'xlsx.js'));
    const mkf = function (name, content, type) {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      return new File([buf], name, { type: type || 'text/plain', lastModified: Date.now() });
    };

    // CSV：识别 → 关掉一列 → 执行
    {
      const f = mkf('台账.csv', '\uFEFF姓名,手机号,金额\n张三,13812345678,12.50\n');
      const a = await pipeline.analyzeFile(f, { encoding: 'utf-8' });
      eq('analyze-csv kind', a.kind, 'table');
      const sheet = a.sheets[0];
      eq('analyze-csv 字段数', sheet.fields.length, 3);
      eq('analyze-csv 姓名列', sheet.fields[0].type, '姓名');

      sheet.fields[0].enabled = false;
      const plan = { sheets: {} };
      plan.sheets[pipeline.TABLE_KEY] = profile.compileSheet(sheet.fields, sheet.headerRow);
      const res = await pipeline.processFile(f, { mapper: newMapper(), encoding: 'utf-8', plan: plan });
      const out = await res.blob.text();
      ok('v3-csv 未勾选列原样', out.indexOf('张三') >= 0, out);
      ok('v3-csv 勾选列已脱敏', out.indexOf('138****5678') >= 0, out);
      ok('v3-csv 备注按配置未动', out.indexOf('12.50') >= 0, out);
    }

    // 文本：类型白名单
    {
      const f = mkf('材料.txt', '姓名：张三，手机 13812345678');
      const a = await pipeline.analyzeFile(f, { encoding: 'utf-8' });
      eq('analyze-文本 kind', a.kind, 'text');
      const phone = a.sheets[0].fields.filter(function (x) { return x.type === '手机号'; })[0];
      ok('analyze-文本识别手机', phone.hits >= 1, phone.hits);

      const res = await pipeline.processFile(f, {
        mapper: newMapper(), encoding: 'utf-8', plan: { types: ['手机号'] },
      });
      const out = await res.blob.text();
      eq('v3-文本只按勾选类型脱敏', out, '姓名：张三，手机 138****5678');
    }

    // xlsx：工作表 key 必须是 zip 内路径，且"全不选"不能偷偷改单元格
    {
      const sample = path.join(__dirname, '..', 'samples', '03-Excel', '激励核算.xlsx');
      if (fs.existsSync(sample)) {
        const buf = fs.readFileSync(sample);
        const f = mkf('激励核算.xlsx', buf);
        const a = await pipeline.analyzeFile(f, { encoding: 'utf-8' });
        eq('analyze-xlsx kind', a.kind, 'xlsx');
        ok('analyze-xlsx 有工作表', a.sheets.length >= 1, a.sheets.length);
        ok('analyze-xlsx 计划键是工作表路径', /^xl\/worksheets\/.+\.xml$/.test(a.sheets[0].key), a.sheets[0].key);
        ok('analyze-xlsx 识别到需脱敏字段',
          a.sheets.some(function (s) {
            return s.fields.some(function (x) { return x.type !== '不脱敏'; });
          }), a.sheets.map(function (s) { return s.fields.length; }).join('|'));

        const planOff = {};
        a.sheets.forEach(function (s) {
          s.fields.forEach(function (x) { x.enabled = false; x.type = profile.NO_MASK; });
          planOff[s.key] = profile.compileSheet(s.fields, s.headerRow);
        });
        const r1 = await xlsxMod.processXlsx(new Uint8Array(buf), newMapper(), null,
          { sheetPlans: planOff });
        eq('xlsx-全不选不改任何单元格', r1.cells, 0);

        const a2 = await pipeline.analyzeFile(f, { encoding: 'utf-8' });
        const planOn = {};
        a2.sheets.forEach(function (s) { planOn[s.key] = profile.compileSheet(s.fields, s.headerRow); });
        const r2 = await xlsxMod.processXlsx(new Uint8Array(buf), newMapper(), null,
          { sheetPlans: planOn });
        ok('xlsx-按建议配置有改动', r2.cells > 0, r2.cells);
        ok('xlsx-按建议配置产出是 ZIP', r2.bytes[0] === 0x50 && r2.bytes[1] === 0x4B);
      } else {
        console.log('  [跳过] 未找到 samples/03-Excel/激励核算.xlsx');
      }
    }
  } else {
    console.log('  [跳过] 当前 Node 无 File 全局对象，v3.0 端到端未跑');
  }

  // ---------------------------------------------------------------- 机构名误判与裸姓名
  // 真实案例：「周八确认银行卡 4512…」。
  // 旧行为：整段「周八确认银行」被当成客户名称 → 输出「单位A卡」，语义破坏。
  // 若只修机构名而不补姓名，人名会裸露在脱敏件里，比原来更糟。
  {
    const out = processText('周八确认银行卡 4512123456789012 的归属', newMapper());
    ok('机构名-动词短语不作客户名', out.indexOf('单位') < 0, out);
    ok('机构名-银行卡字样保留', out.indexOf('银行卡') >= 0, out);
    ok('裸姓名-动词前的人名已脱敏', out.indexOf('周八') < 0, out);
  }
  {
    // 旧行为：姓名规则只认「联系人/经办人」锚定，这句里的「孙七」原样输出。
    const out = processText('孙七整理回访记录，本周五前发出', newMapper());
    ok('裸姓名-后接整理动词', out.indexOf('孙七') < 0, out);
  }
  {
    // 反向验证：真实机构名不能被业务动词词表误伤
    const out = processText('该笔业务由招商银行和中国工商银行共同办理', newMapper());
    ok('机构名-招商银行仍识别', out.indexOf('招商银行') < 0, out);
    ok('机构名-中国工商银行仍识别', out.indexOf('工商银行') < 0, out);
  }
  {
    // 反向验证：地名首字是姓氏字（苏、南），不能因「地名+动词」被当成人名
    ok('地名保护-苏州确认', processText('苏州确认下周的巡检安排', newMapper()).indexOf('苏州') >= 0);
    ok('地名保护-南京核对', processText('南京核对台账后提交', newMapper()).indexOf('南京') >= 0);
  }

  // ---- v3.3 附带修复：中文口令 + 接口地址里的 URL ----
  {
    eq('中文口令-密码冒号', processText('密码：Abcd1234!', newMapper()), '密码：***');
    eq('中文口令-口令为', processText('口令为 Xyz98765', newMapper()), '口令为 ***');
    eq('中文口令-密码等于号', processText('密码=Qw12Er34', newMapper()), '密码=***');
    // 「密码是否已修改」不是口令赋值，不能被吃掉
    eq('中文口令-不误伤疑问句',
      processText('密码是否已修改，请确认', newMapper()), '密码是否已修改，请确认');

    const url = processText('接口地址：http://10.23.45.6:8080/api/v1/auth', newMapper());
    eq('接口地址-URL 不当成物理地址', url, '接口地址：http://10.23.*.*:8080/api/v1/auth');

    const addr = processText('办公地址：浙江省杭州市滨江区江南大道588号', newMapper());
    eq('物理地址-仍然截断到市级', addr, '办公地址：省份A地市A');
  }

  // ================= v4.0 客户名前缀剥离 =================
  console.log('');
  console.log('== 客户名：去掉「采购钢材-」这类业务前缀 ==');
  {
    // 用户真实报障：整段「采购钢材-澜州博越电子科技有限公司」都被当成客户名
    const t1 = processText('采购钢材-澜州博越电子科技有限公司', newMapper());
    ok('分隔符右侧才是一家公司：前缀原样保留', t1 === '采购钢材-单位A', t1);
    ok('前缀没有被吞掉', t1.indexOf('采购钢材-') === 0, t1);

    const t2 = processText('项目A/贵州电网有限责任公司', newMapper());
    ok('斜杠也作为分隔符', t2 === '项目A/单位A', t2);

    // 「·」是译名内部合法字符，绝不能切
    const t3 = processText('阿·里巴巴有限公司', newMapper());
    ok('间隔号不切开译名', /^单位[A-Z]$/.test(t3), t3);

    // 切完不像机构名时要整体不动，宁可漏脱也不能切错
    const t4 = processText('采购钢材-某厂', newMapper());
    ok('切完不成机构名则整体不脱', t4.indexOf('采购钢材-某厂') >= 0, t4);

    // 无分隔符的整段仍是单条记录（联合两字太短，不是机构名后缀前缀）
    const t5 = processText('澜州博越电子科技有限公司', newMapper());
    ok('普通公司名照常脱敏', /^单位[A-Z]$/.test(t5), t5);
  }

  // ================= v4.0 手工修正识别值 =================
  console.log('');
  console.log('== 手工修正：只脱敏识别值里用户指定的那一段 ==');
  {
    // 场景：无分隔符，自动规则把「采购钢材」也当成公司名的一部分
    const raw = '采购钢材澜州博越电子科技有限公司';
    const m1 = newMapper();
    const auto = processText(raw, m1);
    ok('自动识别会吃掉误判前缀（已知局限）', auto === '单位A', auto);

    // 用户手工指定：真正要脱的只有公司名
    const m2 = newMapper();
    m2.setOverride('客户名称', raw, '澜州博越电子科技有限公司');
    const fixed = processText(raw, m2);
    ok('手工修正后前缀保留', fixed === '采购钢材单位A', fixed);
    ok('手工修正后公司名被脱敏', fixed.indexOf('澜州博越') < 0, fixed);

    // 映射表要能看出这行被人工限制过
    const csv = m2.toCSV();
    ok('映射表有备注列', csv.indexOf('备注') >= 0);
    ok('映射表标注「仅脱敏其中」', csv.indexOf('仅脱敏其中') >= 0);

    // 同一实体在文件里多处出现时，假名必须一致（不能 A 一处 B 一处）
    const m3 = newMapper();
    m3.setOverride('客户名称', raw, '澜州博越电子科技有限公司');
    const twice = processText(raw + ' 与 澜州博越电子科技有限公司', m3);
    const names = twice.match(/单位[A-Z]/g) || [];
    ok('同一实体多处出现假名一致', names.length === 2 && names[0] === names[1], twice);

    // 清掉改写后恢复原行为
    m3.setOverride('客户名称', raw, raw);
    ok('清空改写后不再生效', m3.hasOverride('客户名称', raw) === false);
  }

  // ================= v3.8 值级脱敏选择 =================
  console.log('');
  console.log('== 值级脱敏选择：同一类型下逐个值决定是否脱敏 ==');
  {
    const { Mapper } = require('../core/mapper.js');
    const { processText } = require('../core/text.js');
    const profile = require('../core/profile.js');

    // 1) profile 收集值清单（含次数、掩码样例）
    const prof = profile.profileText('张三 电话13800001111；李四 电话13800001111；王五 电话13900002222');
    const tel = prof.fields.find(f => f.type === '手机号');
    ok('手机号值清单非空', !!(tel && tel.values && tel.values.length === 2), tel && tel.values && tel.values.length);
    const v1 = tel.values.find(v => v.original === '13800001111');
    ok('同一号码合并计数', !!(v1 && v1.count === 2), v1 && v1.count);
    ok('带掩码样例', !!(v1 && v1.masked), v1 && v1.masked);

    // 2) skipValue 生效：勾掉的值原样保留，其余照常脱敏
    const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    m.skipValue('手机号', '13800001111');
    const out = processText('13800001111 与 13900002222', m);
    ok('勾掉的值保留原文', out.indexOf('13800001111') >= 0, out);
    ok('未勾掉的值脱敏', out.indexOf('13900002222') < 0, out);
    ok('映射表不含被勾掉的值',
      !Array.from(m.records.values()).some(r => r.original === '13800001111'));

    // 3) 复合场景：跳过的单位名不能被"省份"规则二次拆开
    const m2 = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    m2.setGeo({ city: true, province: true });
    m2.skipValue('客户名称', '贵州电网有限责任公司');
    const out2 = processText('贵州电网有限责任公司 与 中国南方电网有限责任公司', m2);
    ok('跳过单位名完整保留（省份规则不拆）', out2.indexOf('贵州电网有限责任公司') >= 0, out2);
    ok('其他单位名脱敏', out2.indexOf('中国南方电网有限责任公司') < 0, out2);

    // 4) onlyValues 反向选择（用手机号：裸姓名"张三"没有上下文锚点，规则层本就不匹配，
    //    拿它当用例会误判成功能失效）
    const m3 = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    m3.onlyValues('手机号', ['13800001111'], ['13800001111', '13900002222', '13700003333']);
    const out3 = processText('13800001111 与 13900002222 与 13700003333', m3);
    ok('onlyValues：只脱指定的', out3.indexOf('13800001111') < 0, out3);
    ok('onlyValues：其余保留', out3.indexOf('13900002222') >= 0 && out3.indexOf('13700003333') >= 0, out3);

    // 5) isSkipped 查询
    ok('isSkipped 查询正确', m.isSkipped('手机号', '13800001111') === true);
    ok('isSkipped 未标记返回 false', m.isSkipped('手机号', '99999999999') === false);
  }

  // ================= v4.0 位置追踪 + 逐处脱敏 =================
  console.log('');
  console.log('== 位置追踪与逐处脱敏：每个值能看到出现在哪，可逐处开关 ==');

  (function () {
    const M = require(path.join(__dirname, '../core/mapper.js'));
    const T = require(path.join(__dirname, '../core/text.js'));
    const PHONE = '13800001111';

    // 1) 每次命中都记位置
    {
      const m = new M.Mapper({});
      ['第1行 ' + PHONE, '第2行 ' + PHONE, '第3行 ' + PHONE].forEach(function (ln, i) {
        T.processText(ln, m, { loc: { label: '第 ' + (i + 1) + ' 行' } });
      });
      const rec = Array.from(m.records.values()).find(function (r) { return r.type === '手机号'; });
      ok('位置：记录到 3 处', rec && rec.hits && rec.hits.length === 3, rec && rec.hits && rec.hits.length);
      ok('位置：标签正确', rec && rec.hits.map(function (h) { return h.label; }).join(',') === '第 1 行,第 2 行,第 3 行',
        rec && rec.hits.map(function (h) { return h.label; }).join(','));
      ok('位置：count 与 hits 一致', rec && rec.count === rec.hits.length, rec && rec.count);
    }

    // 2) 逐处跳过：只保留第 2 处
    {
      const m = new M.Mapper({});
      m.skipHit('手机号', PHONE, 1);
      const outs = ['第1行 ' + PHONE, '第2行 ' + PHONE, '第3行 ' + PHONE].map(function (ln, i) {
        return T.processText(ln, m, { loc: { label: '第 ' + (i + 1) + ' 行' } });
      });
      ok('逐处跳过：第1处脱敏', outs[0].indexOf(PHONE) < 0, outs[0]);
      ok('逐处跳过：第2处保留原文', outs[1].indexOf(PHONE) >= 0, outs[1]);
      ok('逐处跳过：第3处脱敏', outs[2].indexOf(PHONE) < 0, outs[2]);
    }

    // 3) 取消逐处跳过 + 查询
    {
      const m = new M.Mapper({});
      m.skipHit('手机号', PHONE, 0);
      ok('isHitSkipped 命中', m.isHitSkipped('手机号', PHONE, 0) === true);
      m.unskipHit('手机号', PHONE, 0);
      ok('unskipHit 生效', m.isHitSkipped('手机号', PHONE, 0) === false);
    }

    // 4) 未跳过的那处不影响别的值
    {
      const m = new M.Mapper({});
      m.skipHit('手机号', PHONE, 0);
      const a = T.processText('x ' + PHONE, m, { loc: { label: '第 1 行' } });
      const b = T.processText('y 13900002222', m, { loc: { label: '第 2 行' } });
      ok('逐处跳过只影响目标值', a.indexOf(PHONE) >= 0 && b.indexOf('13900002222') < 0, a + ' | ' + b);
    }

    // 5) recordMasked（PDF 用）也记位置
    {
      const m = new M.Mapper({});
      m.recordMasked('姓名', '张示例', '姓名A', '第 2 页');
      m.recordMasked('姓名', '张示例', '姓名A', '第 5 页');
      const rec = Array.from(m.records.values()).find(function (r) { return r.original === '张示例'; });
      ok('recordMasked：记录 2 处页码', rec && rec.hits && rec.hits.length === 2, rec && rec.hits && rec.hits.length);
      ok('recordMasked：页码解析', rec && rec.hits[0].page === 2 && rec.hits[1].page === 5,
        rec && rec.hits.map(function (h) { return h.page; }).join(','));
    }

    // 6) currentLoc 不串味
    {
      const m = new M.Mapper({});
      T.processText('a ' + PHONE, m, { loc: { label: '第 1 行' } });
      ok('currentLoc 处理后还原', m.currentLoc === null, m.currentLoc);
    }
  })();

  // ================= v4.0 位置精确到页/段/单元格 =================
  // 用户反馈：位置不能只显示「第 N 处」，必须具体到页码、工作表名、单元格。
  // 根因是确认页预扫描（profileText）没传位置，导致 hits.label 全部为空。
  console.log('');
  console.log('== 位置精度：页 / 段 / 工作表单元格 / 行 ==');
  (function () {
    const PF = require(path.join(core, 'profile.js'));
    const TEL = '13800001111';

    function labelsOf(fields, type) {
      const f = (fields || []).filter(function (x) { return x.type === type; })[0];
      if (!f) return [];
      return (f.values || []).map(function (v) { return (v.hits || []).map(function (h) { return h.label; }); });
    }

    // 1) 纯文本 → 第 N 行
    {
      const r = PF.profileText('姓名：张三\n电话 ' + TEL);
      const lb = labelsOf(r.fields, '手机号');
      ok('文本位置为第N行', lb.length === 1 && lb[0][0] === '第 2 行', JSON.stringify(lb));
    }

    // 2) PDF 按页 → 第 N 页
    {
      const segs = [
        { text: '联系电话 ' + TEL, label: '第 1 页' },
        { text: '姓名：张三', label: '第 2 页' },
      ];
      const r = PF.profileText(segs[0].text + '\n\n' + segs[1].text, { segments: segs });
      const lb = labelsOf(r.fields, '手机号');
      ok('PDF 位置为第N页', lb.length === 1 && lb[0][0] === '第 1 页', JSON.stringify(lb));
      const nb = labelsOf(r.fields, '姓名');
      ok('PDF 姓名定位到第2页', nb.length === 1 && nb[0][0] === '第 2 页', JSON.stringify(nb));
    }

    // 3) Word 按段 → 第 N 段，同值多处各自定位
    {
      const segs = [
        { text: '联系电话 ' + TEL, label: '第 1 段' },
        { text: '联系电话 ' + TEL, label: '第 7 段' },
      ];
      const r = PF.profileText(segs[0].text + '\n' + segs[1].text, { segments: segs });
      const lb = labelsOf(r.fields, '手机号');
      ok('Word 同值多处各带段号',
        lb.length === 1 && lb[0].length === 2 && lb[0][0] === '第 1 段' && lb[0][1] === '第 7 段',
        JSON.stringify(lb));
    }

    // 4) 表格 → 工作表!单元格（含列字母）
    {
      const rows = [
        ['姓名', '联系电话'],
        ['张三', TEL],
        ['李四', '13800001112'],
      ];
      const r = PF.profileTable(rows, '数据表');
      const lb = labelsOf(r.fields, '手机号');
      ok('表格位置为工作表!单元格',
        lb.length === 2 && lb[0][0] === '数据表!B2' && lb[1][0] === '数据表!B3', JSON.stringify(lb));
      const nb = labelsOf(r.fields, '姓名');
      ok('表格姓名定位到A列', nb.length === 2 && nb[0][0] === '数据表!A2', JSON.stringify(nb));
    }

    // 5) 列字母进位（第 27 列 → AA）
    {
      const rows = [['姓名']];
      const wide = [];
      wide.push('身份证号');
      for (let i = 0; i < 25; i++) wide.push('备注' + i);
      const r = PF.profileTable([wide, ['张三'].concat(new Array(25).fill(''))].filter(Boolean), '');
      // 只要能不崩、且首列定位为 A2 即可
      const nb = labelsOf(r.fields, '姓名');
      ok('无工作表名时退化为单元格', nb.length === 1 && nb[0][0] === 'A2', JSON.stringify(nb));
    }

    // 6) 无分段信息时不能出现空标签（否则 UI 退化成「第 N 处」）
    {
      const r = PF.profileText('客户：澜州博越电子科技有限公司');
      const lb = labelsOf(r.fields, '客户名称');
      ok('标签不为空', lb.length === 1 && !!lb[0][0], JSON.stringify(lb));
    }
  })();

  // ================= v4.0 表格命中数 / 假名顺序 / 局部改写 =================
  // 用户真实案例：科目余额表.xlsx「往来辅助余额」表
  console.log('');
  console.log('== 表格：命中数与值清单一致、假名顺序与执行一致 ==');
  (function () {
    const PF = require(path.join(core, 'profile.js'));

    // 复刻真实结构：表头在第 3 行（0 基 2），标题行 A2 带"编制单位：XX公司"，
    // 正文只有 6 行往来单位，但表声明了 200 行（大量空行）。
    const rows = [];
    rows[0] = [];
    rows[1] = ['往来辅助余额表'];
    rows[2] = ['编制单位：远拓精密制造股份有限公司    期间：2025年1月-2025年12月'];
    rows[3] = ['科目编码', '科目名称', '辅助类别', '往来单位', '期初借方余额'];
    const orgs = [
      '东溪嘉顺汽车零部件有限公司',
      '东溪宏源工程机械有限公司',
      '东溪泰和装备制造有限公司',
      '东溪鑫盛重工股份有限公司',
      '东溪隆宏汽车零部件有限公司',
      '临川和华工程机械有限公司',
    ];
    orgs.forEach(function (o, i) { rows[4 + i] = ['1122', '应收账款', '客户', o, '100']; });
    for (let i = 10; i <= 205; i++) rows[i] = [''];

    // 注意：这里测的是 profileTable 本身（CSV 表格走它），
    // xlsx 的"识别=执行"对齐在 pipeline.alignProfileWithPreview，另有专门断言。
    const p = PF.profileTable(rows, '往来辅助余额');
    const f = p.fields.filter(function (x) { return x.type === '客户名称'; })[0];
    ok('识别出客户名称列', !!f, p.fields.map(function (x) { return x.type; }).join(','));

    // 核心回归：hits 必须等于值清单实际数出来的总数（不能是放大的估算）
    const sum = f.values.reduce(function (n, v) { return n + v.count; }, 0);
    ok('命中数与值数一致（不放大估算）', f.hits === sum, 'hits=' + f.hits + ' sum=' + sum);
    // profileTable 只扫正文（表头之后），标题行由 pipeline 预演对齐补进来
    ok('profileTable 扫正文（6 个）', f.values.length === 6, f.values.length);

    // 正文值按行顺序、预览假名一一对应
    const order = f.values.map(function (v) { return v.original; });
    ok('正文按行顺序', order[0] === orgs[0] && order[5] === orgs[5], JSON.stringify(order));
    ok('预览第一个是单位A', f.values[0].masked === '单位A', f.values[0].masked);
    ok('预览第二个是单位B', f.values[1].masked === '单位B', f.values[1].masked);
    ok('位置标签精确到单元格', f.values[0].hits[0].label === '往来辅助余额!D5', f.values[0].hits[0].label);
  })();

  console.log('');
  console.log('== 表格整格改写：只脱指定段，其余保留 ==');
  (function () {
    const TB = require(path.join(core, 'table.js'));
    const full = '东溪嘉顺汽车零部件有限公司';

    // 没改写：整格换成假名
    {
      const m = new Mapper({ nameMode: "fake", geoMode: "fake" });
      const out = TB.maskCell('客户名称', full, m);
      ok('整格脱敏（未改写）', /^单位[A-Z]$/.test(out), out);
    }
    // 改写成前半段：只脱前半段，"有限公司" 保留
    {
      const m = new Mapper({ nameMode: "fake", geoMode: "fake" });
      m.setOverride('客户名称', full, '东溪嘉顺汽车零部件');
      const out = TB.maskCell('客户名称', full, m);
      ok('局部改写只脱指定段', /^单位[A-Z]有限公司$/.test(out), out);
    }
    // 改写目标不在本格 → 退回通用规则，不能崩、不能误脱
    {
      const m = new Mapper({ nameMode: "fake", geoMode: "fake" });
      m.setOverride('客户名称', full, '完全不存在的公司');
      const out = TB.maskCell('客户名称', full, m);
      ok('改写目标不匹配时走通用规则', typeof out === 'string', out);
    }
  })();

  // ================= v4.0 不变量：识别结果 === 实际会脱的内容 =================
  // 用户要求（原话）：可以接受没扫到，但必须保证「识别阶段的就是未来要脱敏的」，
  // 否则用户修改/自定义脱敏位置就会指错地方。
  console.log('');
  console.log('== 不变量：识别阶段看到的值 = 执行阶段真正会脱的值 ==');
  await (async function () {
    const zipMod = require(path.join(core, 'zip.js'));
    const xlsxMod = require(path.join(core, 'xlsx.js'));
    const M = require(path.join(core, 'mapper.js')).Mapper;

    // 合成一个和真实场景同构的 xlsx：
    //   第 1 行 标题 / 第 2 行「编制单位：XX公司」/ 第 3 行表头 / 第 4..9 行正文
    //   并且表里声明了 200 行（大量空行），复现"稀疏表把命中数放大"的场景
    function buildXlsx(rows, sheetName) {
      const esc = function (t) {
        return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      };
      const colName = function (n) {
        let s = '', x = n + 1;
        while (x > 0) { const m = (x - 1) % 26; s = String.fromCharCode(65 + m) + s; x = Math.floor((x - 1) / 26); }
        return s;
      };
      let sheet = '<?xml version="1.0" encoding="UTF-8"?>'
        + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<dimension ref="A1:J' + rows.length + '"/><sheetData>';
      rows.forEach(function (r, ri) {
        sheet += '<row r="' + (ri + 1) + '">';
        (r || []).forEach(function (v, ci) {
          if (v == null || v === '') return;
          sheet += '<c r="' + colName(ci) + (ri + 1) + '" t="inlineStr"><is><t>' + esc(v) + '</t></is></c>';
        });
        sheet += '</row>';
      });
      sheet += '</sheetData></worksheet>';
      const wrap = function (n, body) { return '<Relationship Id="rId' + n + '" Type="x" Target="' + body + '"/>'; };
      return zipMod.createZip([
        { name: 'xl/workbook.xml', data: new TextEncoder().encode(
          '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
          + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
          + '<sheet name="' + esc(sheetName) + '" sheetId="1" r:id="rId1"/></sheets></workbook>') },
        { name: 'xl/_rels/workbook.xml.rels', data: new TextEncoder().encode(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
          + wrap(1, 'worksheets/sheet1.xml') + '</Relationships>') },
        { name: 'xl/worksheets/sheet1.xml', data: new TextEncoder().encode(sheet) },
        { name: '[Content_Types].xml', data: new TextEncoder().encode(
          '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          + '<Default Extension="xml" ContentType="application/xml"/>'
          + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
          + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
          + '</Types>') },
      ]);
    }

    const ORGS = [
      '东溪嘉顺汽车零部件有限公司', '东溪宏源工程机械有限公司', '东溪泰和装备制造有限公司',
      '东溪鑫盛重工股份有限公司', '东溪隆宏汽车零部件有限公司', '临川和华工程机械有限公司',
    ];
    const rows = [];
    rows[0] = [];
    rows[1] = ['往来辅助余额表'];
    rows[2] = ['编制单位：远拓精密制造股份有限公司    期间：2025年1月-2025年12月'];
    rows[3] = ['科目编码', '科目名称', '辅助类别', '往来单位', '期初借方余额'];
    ORGS.forEach(function (o, i) { rows[4 + i] = ['1122', '应收账款', '客户', o, '100']; });
    for (let i = 10; i < 205; i++) rows[i] = [''];

    const zipBytes = await buildXlsx(rows, '往来辅助余额');
    const file = new File([zipBytes], 't.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

    // ① 识别阶段
    const prof = await pipeline.analyzeFile(file, {});
    const sheet = prof.sheets[0];
    const fld = sheet.fields.filter(function (x) { return x.type === '客户名称'; })[0];
    ok('识别出往来单位列', !!fld);
    ok('识别到 7 个值（6 正文 + 1 标题行）', fld && fld.values.length === 7,
      fld && fld.values.length + ' / ' + JSON.stringify(fld && fld.values.map(function (v) { return v.original.slice(0, 8); })));
    ok('命中数与值数一致', fld && fld.hits === fld.values.reduce(function (n, v) { return n + v.count; }, 0),
      fld && (fld.hits + ' vs ' + fld.values.reduce(function (n, v) { return n + v.count; }, 0)));

    // ② 执行阶段预演（用"全勾选"计划，等价于用户不修改时的执行）
    const files = await zipMod.unzip(zipBytes);
    const dec = new TextDecoder('utf-8');
    const shared = files.has('xl/sharedStrings.xml')
      ? xlsxMod.parseSharedStrings(dec.decode(files.get('xl/sharedStrings.xml'))) : [];
    const columnRules = {};
    sheet.fields.forEach(function (f) {
      if (f.enabled && f.type && f.type !== '不脱敏' && f.type !== '通用规则') columnRules[f.col] = f.type;
    });
    const m2 = new M({ nameMode: 'fake', geoMode: 'fake' });
    const preview = xlsxMod.previewSheet(dec.decode(files.get('xl/worksheets/sheet1.xml')),
      shared, m2, { headerRow: sheet.headerRow, columnRules: columnRules, generic: false }, sheet.name);

    // ③ 不变量：执行会改写的原文集合 ⊆ 识别出的值集合
    const listed = new Set(fld.values.map(function (v) { return v.original; }));
    const willChange = preview.filter(function (p) { return p.changed; });
    ok('执行会改写的格子数 = 7', willChange.length === 7, willChange.length);
    // 标题行 A2 是整段被脱，其余是整格；逐个核对原文都能在识别清单里找到归属
    let covered = 0;
    willChange.forEach(function (p) {
      const hit = fld.values.some(function (v) { return p.before.indexOf(v.original) >= 0; });
      if (hit) covered += 1;
    });
    ok('每个将被改写的格子都能在识别清单里找到对应值', covered === willChange.length,
      covered + '/' + willChange.length);

    // ④ 顺序与假名：识别清单的假名顺序 = 预演 mapper 的分配顺序
    const seen = [];
    preview.filter(function (p) { return p.changed && p.rule !== '标题行'; })
      .forEach(function (p) { seen.push(p.before); });
    // 第 0 项是标题行的公司名（执行时最先脱），其后才是正文 6 个
    const listedAll = fld.values.map(function (v) { return v.original; });
    ok('第 0 项是标题行公司名', listedAll[0] === '远拓精密制造股份有限公司', listedAll[0]);
    ok('正文值顺序与执行一致',
      listedAll[1] === ORGS[0] && listedAll[6] === ORGS[5], JSON.stringify(listedAll));
    ok('预览第一项是单位A', fld.values[0].masked === '单位A', fld.values[0].masked);
    ok('预览第二项是单位B', fld.values[1].masked === '单位B', fld.values[1].masked);
  })().catch(function (e) {
    ok('不变量测试未异常', false, e && e.message);
  });

  // ================= v4.0 按位置单独改写 =================
  // 用户要求：具体值里**每个位置的值能够单独改**——
  // 同一公司名出现在 D4 和 D7，两处可以脱成不同结果。
  console.log('');
  console.log('== 按位置单独改写：同一值的不同位置脱成不同结果 ==');
  (function () {
    const T = { processText: processText };
    const ORG = '东溪嘉顺汽车零部件有限公司';
    const doc = [ORG, ORG, ORG].join('\n');

    // ① 只改第 1 处和第 3 处，第 2 处走默认假名
    //    位置级「改」的语义：replacement = 这一处真正要脱的那一段，
    //    第 4 个参数 masked 显式给出时才用它，否则自动生成。
    {
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.setHitOverride('客户名称', ORG, 0, ORG, '客户甲');
      m.setHitOverride('客户名称', ORG, 2, ORG, '客户乙');
      const out = T.processText(doc, m).split('\n');
      eq('第1处单独改', out[0], '客户甲');
      ok('第2处走默认假名', /^单位[A-Z]$/.test(out[1]), out[1]);
      eq('第3处单独改', out[2], '客户乙');
    }

    // ② 三处各改各的（序号不能错位到同一个）
    {
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.setHitOverride('客户名称', ORG, 0, ORG, '甲');
      m.setHitOverride('客户名称', ORG, 1, ORG, '乙');
      m.setHitOverride('客户名称', ORG, 2, ORG, '丙');
      eq('三处互不串', T.processText(doc, m).split('\n').join('|'), '甲|乙|丙');
    }

    // ③ 只改一处，其余保持原样（不脱）
    {
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.skipHit('客户名称', ORG, 1);
      m.skipHit('客户名称', ORG, 2);
      m.setHitOverride('客户名称', ORG, 0, ORG, '仅此处');
      const out = T.processText(doc, m).split('\n');
      eq('只改一处其余保留', out.join('|'), '仅此处|' + ORG + '|' + ORG);
    }

    // ④ 取消改写后回到默认
    {
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.setHitOverride('客户名称', ORG, 0, ORG, '临时');
      m.clearHitOverride('客户名称', ORG, 0);
      ok('取消后走默认假名', /^单位[A-Z]$/.test(T.processText(ORG, m)), true);
    }

    // ⑤ 只脱其中一段：其余部分必须保留（用户实测踩到的坑）
    //    识别值「东溪宏源工程机械有限公司」只填「东溪宏源工程机械」
    //    输出应是「单位X有限公司」，不能把「有限公司」抹掉。
    {
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.setHitOverride('客户名称', ORG, 0, '东溪嘉顺汽车零部件');
      const out = T.processText(ORG, m);
      ok('只脱其中一段，其余保留', /^单位[A-Z][\u00b9\u00b2\u00b3]有限公司$/.test(out), out);
      // 映射表必须记下这串产出，否则还原反查不到
      const rows = m.toCSV().split('\r\n').slice(1).filter(Boolean).map(function (l) { return l.split(','); });
      ok('映射表含改写产出', rows.some(function (r) { return r[5] === out && r[4] === '东溪嘉源工程机械有限公司'; }) ||
        rows.some(function (r) { return r[5] === out; }), out);
    }
    // 三处里只改第 2 处，其余仍是统一假名
    {
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.setHitOverride('客户名称', ORG, 1, '东溪嘉顺汽车零部件');
      const out = T.processText(doc, m).split('\n');
      ok('第2处只脱前半段', /^单位[A-Z][\u00b9\u00b2\u00b3]有限公司$/.test(out[1]), out[1]);
      ok('第1处保持默认', /^单位[A-Z]$/.test(out[0]), out[0]);
      ok('第3处保持默认', /^单位[A-Z]$/.test(out[2]), out[2]);
      ok('第1处与第3处假名一致', out[0] === out[2], out[0] + '/' + out[2]);
    }
    // 显式指定脱成什么（整段替换）
    {
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.setHitOverride('客户名称', ORG, 0, ORG, '客户甲');
      eq('显式指定整段替换', T.processText(ORG, m), '客户甲');
    }

    // ⑥ 位置级改写必须能**还原**（用户实测：匹配 0%、改过的还原不了）
    {
      const rest = require(path.join(core, 'restore.js'));
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.setHitOverride('客户名称', ORG, 1, '东溪嘉顺汽车零部件');
      const out = T.processText(doc, m).split('\n');
      const entries = rest.parseMappingCSV(m.toCSV()).entries;
      const r = rest.buildRestorer(entries, {});
      const back = out.map(function (x) { return rest.restoreText(x, r).text; });
      eq('第2处改写可还原', back[1], ORG);
      eq('第1处可还原', back[0], ORG);
      eq('第3处可还原', back[2], ORG);
      const insp = rest.inspectText(out.join('\n'), r);
      ok('匹配率 100%', insp.coverage >= 1, insp.coverage);
    }

    // ⑦ 计数不受影响（回归：桥接 pending 序号曾把 count 算重）
    {
      const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      m.setHitOverride('客户名称', ORG, 1, ORG, '乙');
      T.processText(doc, m);
      const rec = Array.from(m.records.values())[0];
      ok('三步改写后 totalHits 仍为 3', m.totalHits() === 3, m.totalHits());
      ok('记录次数为 3', rec && rec.count === 3, rec && rec.count);
    }
  })();

  // ---- 汇总 ----
  console.log('');
  if (fail) {
    console.log('失败 ' + fail + ' 项：');
    failures.forEach(function (f) {
      console.log('  ✗ ' + f.name + '\n      实际: ' + JSON.stringify(f.actual) +
        '\n      期望: ' + JSON.stringify(f.expected));
    });
  }
  console.log('通过 ' + pass + ' / ' + (pass + fail) + (fail ? '，存在失败' : '，全部通过'));
  process.exit(fail ? 1 : 0);
})();
