/**
 * test/restore.js —— 还原引擎回归测试
 *
 *   node test/restore.js
 *
 * 重点验证四件事：
 *   1. 脱敏 → 导出映射表 → 还原，能否逐字回到原文
 *   2. 长假名（客户AA）不会被短假名（客户A）抢先匹配
 *   3. 掩码碰撞时默认不猜（保留原样）
 *   4. 用户编辑后覆盖率能如实下降
 */
'use strict';

const path = require('path');
const fs = require('fs');

const core = path.join(__dirname, '..', 'core');
const { Mapper } = require(path.join(core, 'mapper.js'));
const { processText } = require(path.join(core, 'text.js'));
const table = require(path.join(core, 'table.js'));
const R = require(path.join(core, 'restore.js'));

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

function buildFromCSV(csv) {
  const parsed = R.parseMappingCSV(csv);
  return { parsed, restorer: R.buildRestorer(parsed.entries) };
}

// ---------------------------------------------------------------- 1. CSV 解析
{
  const csv = '\uFEFF序号,红线类别,信息类型,风险等级,原始值,脱敏值,脱敏规则,出现次数,源文件路径\r\n' +
    '1,1.身份标识,姓名,高,张三,客户A,一致性假名,3,客户信息.txt\r\n' +
    '2,2.联系方式,手机号,中,13812345678,138****5678,保留前3后4,2,"a,b.txt"\r\n';
  const p = R.parseMappingCSV(csv);
  eq('解析-条目数', p.entries.length, 2);
  eq('解析-姓名原文', p.entries[0].original, '张三');
  eq('解析-姓名脱敏值', p.entries[0].masked, '客户A');
  eq('解析-次数', p.entries[0].count, 3);
  eq('解析-字段内逗号', p.entries[1].original, '13812345678');
  eq('解析-BOM 已剥离', p.header[0], '序号');

  // 列序不同也能解析
  const csv2 = '信息类型,脱敏值,原始值\n姓名,客户B,李四\n';
  const p2 = R.parseMappingCSV(csv2);
  eq('解析-列序无关', p2.entries[0].original, '李四');
}

// ---------------------------------------------------------------- 2. 分类
{
  const entries = [
    { type: '姓名', original: '张三', masked: '客户A', count: 1 },
    { type: '客户名称', original: '中天浩', masked: '单位A', count: 1 },
    { type: '密钥/口令', original: '***（按策略不记录原文）', masked: '***', count: 5 },
    { type: '影像/生物识别', original: 'x', masked: '[已移除：生物识别/影像]', count: 1 },
    { type: '姓名', original: '王五', masked: '客户A', count: 1 },   // 与张三轮冲突
  ];
  const cls = R.classify(entries);
  eq('分类-唯一 1 条', cls.unique.length, 1);
  eq('分类-歧义 1 组', cls.ambiguous.length, 1);
  eq('分类-歧义候选数', cls.ambiguous[0].candidates.length, 2);
  ok('分类-密钥被跳过', cls.skipped.some(function (s) { return s.entry.type === '密钥/口令'; }));
  ok('分类-影像被跳过', cls.skipped.some(function (s) { return s.entry.type === '影像/生物识别'; }));
}

// ---------------------------------------------------------------- 3. 最长优先
{
  const csv = '信息类型,原始值,脱敏值\n' +
    '姓名,张三,客户A\n' +
    '姓名,李四,客户AA\n' +
    '客户名称,中天浩,单位A\n';
  const { restorer } = buildFromCSV(csv);
  const r = R.restoreText('客户A负责客户AA，单位A承接', restorer);
  eq('匹配-长假名不被截断', r.text, '张三负责李四，中天浩承接');
  eq('匹配-命中计数', r.hits, 3);

  // 短假名单独出现也要能还原
  const r2 = R.restoreText('客户AA', restorer);
  eq('匹配-仅长假名', r2.text, '李四');
}

// ---------------------------------------------------------------- 4. 不加边界断言
{
  const { restorer } = buildFromCSV('信息类型,原始值,脱敏值\n姓名,张三,客户A\n');
  const r = R.restoreText('客户A公司', restorer);
  eq('边界-后接汉字可还原', r.text, '张三公司');
  const r2 = R.restoreText('由客户A、客户A负责', restorer);
  eq('边界-多次出现', r2.text, '由张三、张三负责');
}

// ---------------------------------------------------------------- 5. 碰撞不猜
{
  const csv = '信息类型,原始值,脱敏值\n' +
    '手机号,13812345678,138****5678\n' +
    '手机号,13899995678,138****5678\n';
  const { restorer } = buildFromCSV(csv);
  eq('碰撞-歧义组数', restorer.ambiguous.length, 1);
  const r = R.restoreText('联系 138****5678 确认', restorer);
  eq('碰撞-保留原样不猜', r.text, '联系 138****5678 确认');
  eq('碰撞-不计命中', r.hits, 0);
}

// ---------------------------------------------------------------- 6. 正则元字符
{
  const { restorer } = buildFromCSV('信息类型,原始值,脱敏值\n电子邮箱,zhangsan@example.com,z***n@example.com\n');
  const r = R.restoreText('邮箱 z***n@example.com 已登记', restorer);
  eq('元字符-点号不被当通配', r.text, '邮箱 zhangsan@example.com 已登记');
  const r2 = R.restoreText('邮箱 zXXXn@exampleXcom 不该命中', restorer);
  eq('元字符-相似串不误伤', r2.text, '邮箱 zXXXn@exampleXcom 不该命中');
}

// ---------------------------------------------------------------- 7. 端到端：文本
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'samples', '01-文本', '客户信息.txt'), 'utf8');
  const m = new Mapper();
  const masked = processText(src, m);
  ok('端到端-确有脱敏', masked !== src);
  ok('端到端-原文姓名已消失', masked.indexOf('张三') < 0);

  const { restorer } = buildFromCSV(m.toCSV());
  const back = R.restorePlain(masked, restorer);

  // 密钥按策略不记录原文，永久不可逆，比对时把这几个值排除
  const expected = src
    .replace(/password=\S+/g, 'password=***')
    .replace(/api_key=\S+/g, 'api_key=***')
    .replace(/app_secret=\S+/g, 'app_secret=***');
  eq('端到端-除密钥外逐字还原', back.text, expected);
  ok('端到端-还原命中数大于0', back.hits > 0, back.hits);
  ok('端到端-密钥保持遮蔽', back.text.indexOf('Test@123456') < 0);
}

// ---------------------------------------------------------------- 8. 端到端：多个文本样本
{
  const dir = path.join(__dirname, '..', 'samples', '01-文本');
  const files = fs.readdirSync(dir).filter(function (f) {
    return /\.(txt|md|json|log|html|xml|sql|ya?ml|ini|conf|properties)$/i.test(f);
  });
  let tested = 0;
  let exact = 0;           // 逐字还原的文件数
  let noSecret = 0;        // 不含密钥、理论上应逐字还原的文件数
  let masksGone = 0;       // 可还原假名全部消失的文件数

  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const m = new Mapper();
    const masked = processText(src, m);
    if (masked === src) continue;                    // 无命中的文件跳过
    tested++;

    const { restorer } = buildFromCSV(m.toCSV());
    const back = R.restorePlain(masked, restorer);

    const hasSecret = restorer.skipped.some(function (s) { return s.entry.type === '密钥/口令'; });
    if (!hasSecret) noSecret++;
    if (back.text === src) exact++;
    if (restorer.unique.every(function (u) { return back.text.indexOf(u.masked) < 0; })) masksGone++;
  }

  ok('批量-样本数不少于8', tested >= 8, tested);
  eq('批量-无密钥文件逐字还原', exact, noSecret);
  eq('批量-可还原假名全部消失', masksGone, tested);
}

// ---------------------------------------------------------------- 9. 端到端：CSV 表格
{
  const src = '\uFEFF姓名,手机号,身份证号,金额,备注\r\n' +
    '张三,13812345678,110101199001011234,12800.50,首贷客户\r\n' +
    '李四,13900000002,31010119851212345X,8600.00,二次转化\r\n';
  const rows = table.parseDelimited(src, ',');
  const m = new Mapper();
  const res = table.processTableRows(rows, m);
  const maskedCsv = table.stringifyDelimited(res.rows, ',');

  const { restorer } = buildFromCSV(m.toCSV());
  const back = R.restoreDelimited('\uFEFF' + maskedCsv, restorer, ',');
  eq('表格-逐字还原', back.text, src);
  ok('表格-有命中', back.hits >= 4, back.hits);
}

// ---------------------------------------------------------------- 10. 编辑后覆盖率
{
  const src = '姓名：张三，手机 13812345678，地址：浙江省杭州市西湖区文三路100号';
  const m = new Mapper();
  const masked = processText(src, m);
  const { restorer } = buildFromCSV(m.toCSV());

  const before = R.inspectText(masked, restorer);
  eq('覆盖率-原样为1', Math.round(before.coverage * 100), 100);

  // 模拟用户改了其中一个假名
  const edited = masked.replace('客户A', '客户甲');
  const after = R.inspectText(edited, restorer);
  ok('覆盖率-编辑后下降', after.coverage < 1, after.coverage);
  ok('覆盖率-编辑后仍有命中', after.hitEntries >= 1, after.hitEntries);
}

// ---------------------------------------------------------------- 11. 不可还原项
{
  const m = new Mapper();
  processText('password=Test@123456', m);
  const { restorer } = buildFromCSV(m.toCSV());
  eq('密钥-无可还原条目', restorer.unique.length, 0);
  ok('密钥-被记录为跳过', restorer.skipped.length >= 1, restorer.skipped.length);
  const r = R.restoreText('password=***', restorer);
  eq('密钥-不做替换', r.text, 'password=***');
}

// ---------------------------------------------------------------- 12. 上下文消歧
{
  // 直辖市地址会同时产生「地址」和「省份」两条记录，脱敏值都是 省份B。
  // 靠紧邻的提示词判断该用哪一条；没有提示词就不猜。
  const csv = '信息类型,原始值,脱敏值\n' +
    '地址,北京市朝阳区建国路1号,省份B\n' +
    '省份,北京市,省份B\n';
  const { restorer } = buildFromCSV(csv);
  eq('消歧-地址上下文', R.restoreText('联系地址：省份B', restorer).text,
    '联系地址：北京市朝阳区建国路1号');
  eq('消歧-省份上下文', R.restoreText('所属省份：省份B', restorer).text,
    '所属省份：北京市');
  eq('消歧-无线索不猜', R.restoreText('省份B的站点', restorer).text, '省份B的站点');

  // 裸省市与完整地址撞车时也要能分开
  const csv2 = '信息类型,原始值,脱敏值\n' +
    '地址,江苏省南京市鼓楼区中山路8号,省份A地市A\n' +
    '省份,江苏省,省份A\n' +
    '地市,南京市,地市A\n';
  const r2 = buildFromCSV(csv2).restorer;
  eq('消歧-整段地址', R.restoreText('地址：省份A地市A', r2).text,
    '地址：江苏省南京市鼓楼区中山路8号');
  eq('消歧-省市分开', R.restoreText('省份：省份A，地市：地市A', r2).text,
    '省份：江苏省，地市：南京市');
}

// ================= v4.0 还原支持的文件类型 =================
console.log('');
console.log('== 还原支持的文件类型与脱敏侧同步 ==');
{
  // 用户报障：还原时 docx/xlsx/doc 全被拒，只能还原 txt/csv
  // v4.0.x：zip 也可还原（解包后逐成员走各通道，保持目录结构重新打包）
  const yes = ['txt', 'csv', 'docx', 'xlsx', 'doc', 'rtf', 'html', 'zip'];
  const no = ['pdf', 'exe'];
  yes.forEach(function (e) {
    eq('. ' + e + ' 可还原'.replace(' ', ''), R.canRestore(e), true);
  });
  no.forEach(function (e) {
    eq('.' + e + ' 不可还原', R.canRestore(e), false);
  });

  // 大小写与前置点都要容错（用户上传时扩展名可能大写）
  eq('canRestore 容忍大写', R.canRestore('DOCX'), true);
  eq('canRestore 容忍前置点', R.canRestore('.xlsx'), true);

  // PDF 必须给出人话原因，不能只说「不支持」
  const why = R.unreachableReason('pdf');
  eq('PDF 原因提到遮盖', why.indexOf('遮盖') >= 0, true);
  eq('PDF 原因给出替代建议', why.indexOf('Word') >= 0 || why.indexOf('Excel') >= 0, true);
}

// ================= v4.0 假 mapper（供 docx/xlsx 遍历复用） =================
console.log('');
console.log('== makeRestoreMapper：把 restorer 包成 mapper 接口 ==');
{
  const csv = '信息类型,原始值,脱敏值\n' +
    '客户名称,澜州博越电子科技有限公司,单位A\n' +
    '手机号,13800001111,138****1111\n';
  const restorer = buildFromCSV(csv).restorer;
  const fake = R.makeRestoreMapper(restorer);

  eq('假 mapper 能还原公司名', fake.get('客户名称', '单位A'), '澜州博越电子科技有限公司');
  eq('假 mapper 能还原手机号', fake.get('手机号', '138****1111'), '13800001111');
  // 关键防御：未命中时必须原样返回，绝不能返回 undefined（会把文件写坏）
  eq('未命中返回原文而非 undefined', fake.get('客户名称', '不存在的值'), '不存在的值');
  eq('传入 null 不崩', fake.get('客户名称', null), null);
  // docx/xlsx 内部会读这些状态，缺了会抛 TypeError
  eq('maskGeo 兜底不崩', fake.maskGeo('省份A'), '省份A');
  eq('setGeo 可链式调用', typeof fake.setGeo({}), 'object');
  ok('skipValues 是 Set', fake.skipValues instanceof Set);

  // 命中计数要能累加（用于报告还原了多少处）
  const before = fake.stat.hits;
  fake.get('客户名称', '单位A');
  eq('命中计数递增', fake.stat.hits > before, true);
}

// ---------------------------------------------------------------- 局部改写值的还原
// 用户一定会踩的坑：把「东溪宏源工程机械有限公司」改成只脱「东溪宏源工程机械」，
// 脱敏产物是「单位C有限公司」，映射表若按整段原文记录，还原就会变成
// 「东溪宏源工程机械有限公司有限公司」——多出一截，文件被写坏。
console.log('');
console.log('== 局部改写（只脱其中一段）的还原 ==');
{
  const M = require(path.join(core, 'mapper.js')).Mapper;

  // ① 映射表必须记录"真正被替换的文本"，而不是整段识别值
  {
    const m = new M({ nameMode: 'fake', geoMode: 'fake' });
    const full = '东溪宏源工程机械有限公司';
    m.setOverride('客户名称', full, '东溪宏源工程机械');
    m.get('客户名称', '东溪宏源工程机械');       // 模拟执行阶段命中被改写的那一段
    const rec = Array.from(m.records.values()).filter(function (r) { return r.masked === '单位A'; })[0];
    ok('记录里有 actualOriginal', !!rec && rec.actualOriginal === '东溪宏源工程机械',
      rec && rec.actualOriginal);
    const csv = m.toCSV();
    ok('映射表原始值列写真正替换的文本', /,东溪宏源工程机械,单位A,/.test(csv), csv.split('\r\n')[1]);
    ok('备注保留完整识别值', /原识别值：东溪宏源工程机械有限公司/.test(csv));
  }

  // ② 还原：单位C有限公司 → 东溪宏源工程机械有限公司（不能重复"有限公司"）
  {
    const rows = [
      ['序号','红线类别','信息类型','风险等级','原始值','脱敏值','脱敏规则','出现次数','源文件路径','备注'],
      ['1','11.经营与商业秘密','客户名称','高','东溪宏源工程机械','单位C','一致性假名','1','a.xlsx','仅脱敏其中：东溪宏源工程机械（原识别值：东溪宏源工程机械有限公司）'],
    ];
    const csv = rows.map(function (r) { return r.join(','); }).join('\r\n') + '\r\n';
    const entries = R.parseMappingCSV(csv).entries;
    const restorer = R.buildRestorer(entries);
    eq('局部改写值可正确还原', R.restoreText('单位C有限公司', restorer).text,
      '东溪宏源工程机械有限公司');
  }

  // ③ 对照：旧映射表（原始值=整段）会多出一截，证明这个修复是必要的
  {
    const csv = '序号,红线类别,信息类型,风险等级,原始值,脱敏值,脱敏规则,出现次数,源文件路径,备注\r\n'
      + '1,11.经营与商业秘密,客户名称,高,东溪宏源工程机械有限公司,单位C,一致性假名,1,a.xlsx,仅脱敏其中：东溪宏源工程机械\r\n';
    const entries = R.parseMappingCSV(csv).entries;
    const restorer = R.buildRestorer(entries);
    ok('旧映射表会重复后缀（说明必须记录真实替换文本）',
      R.restoreText('单位C有限公司', restorer).text === '东溪宏源工程机械有限公司有限公司');
  }
}

// ===== 还原页覆盖率：Office 文件必须先解包取文本 =====
// 用户实测：txt 匹配 100%、xlsx 匹配 0%。
// 根因是还原页把 xlsx 当纯文本按 UTF-8 解码——ZIP 包头解出来是乱码，
// 一个假名都找不到。而且 WPS 导出的 xlsx 单元格常是 t="inlineStr"，必须单独处理。
{
  console.log('');
  console.log('== 还原页：Office 文件文本抽取 ==');
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'assets', 'restore-ui.js'), 'utf8');
  ok('按 ZIP 魔数识别 Office 文件', /0x50.*0x4B[\s\S]{0,40}0x03/.test(uiSrc), true);
  // 回归：zip.js 挂在 DZ 上是 DZ.unzip，不存在 DZ.zip.unzip
  ok('用 DZ.unzip 解包（不是 DZ.zip.unzip）', /DZ\.unzip\s*\|\|/.test(uiSrc), true);
  ok('支持共享字符串 t="s"', uiSrc.indexOf('t="s"') >= 0, true);
  ok('支持内联字符串 t="inlineStr"', uiSrc.indexOf('inlineStr') >= 0, true);
  ok('支持 docx 的 w:t 文本', uiSrc.indexOf('w:t') >= 0 || uiSrc.indexOf('word/document') >= 0, true);
}

// ---------------------------------------------------------------- 汇总
console.log('');
if (fail) {
  console.log('失败 ' + fail + ' 项：');
  failures.forEach(function (f) {
    console.log('  ✗ ' + f.name + '\n      实际: ' + JSON.stringify(f.actual) +
      '\n      期望: ' + JSON.stringify(f.expected));
  });
}
console.log('还原测试：通过 ' + pass + ' / ' + (pass + fail) + (fail ? '，存在失败' : '，全部通过'));
process.exit(fail ? 1 : 0);
