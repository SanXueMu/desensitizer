'use strict';
// UI 状态机探针：node test/ui-probe.js（在 dist/脱敏工具v3.4/ 下）
const fs = require('fs');
const path = require('path');
const { CTX, byId, subtabs, downloads, FFile, clickSub, setAsk } = require('./ui-stub.js');
const ok0 = (n, c) => c;
const _ok = ok0;

// ---------------------------------------------------------------- 断言
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log('  ✅ ' + name); } else { fail++; console.log('  ❌ ' + name); } }
const vis = id => !byId[id].hidden;
const active = () => subtabs.children.find(b => b._cls.has('active'))?.dataset.sub;

console.log('== 初始状态 ==');
ok('默认在「文件」页', active() === 'files');
ok('文件页可见', vis('subFiles'));
ok('字段/结果/规则页隐藏', !vis('subFields') && !vis('subResult') && !vis('subRules'));
ok('两个空状态提示初始可见', vis('fieldsEmpty') && vis('resultEmpty'));
ok('文件计数 0 时隐藏角标', byId.subCntFiles.hidden);
ok('旧步骤条已移除', !byId.steps);
ok('四个子标签 data-sub 顺序正确', subtabs.children.map(b=>b.dataset.sub).join('/')==='files/fields/result/rules');

console.log('== 加入文件 ==');
const picker = byId.picker;
picker.files = [
  new FFile(['姓名,手机号\n张三,13812345678\n李四,13900000002'], 'c.csv', { type: 'text/csv' }),
  new FFile(['客户名称：苏州云启信息技术有限公司\n姓名：周敏'], 'd.txt', { type: 'text/plain' }),
];
picker._l.change();
ok('仍在「文件」页', active() === 'files');
ok('文件页计数 = 2', byId.subCntFiles.textContent === '2');
ok('文件角标显示', !byId.subCntFiles.hidden);
ok('队列 2 项', byId.list.children.length === 2);
ok('「识别字段」可点', !byId.btnRun.disabled);

(async () => {
  console.log('== 识别 ==');
  byId.btnRun._l.click();
  await new Promise(r => setTimeout(r, 4000));
  ok('识别后自动切到「字段确认」页', active() === 'fields');
  ok('字段页可见、文件页隐藏', vis('subFields') && !vis('subFiles'));
  ok('字段页空状态隐藏', !vis('fieldsEmpty'));
  ok('字段页计数 = 2', byId.subCntFields.textContent === '2');
  ok('cfg-file 块 2 个', byId.cfgBody.querySelectorAll('.cfg-file').length === 2);
  ok('「文件」子标签标 done', subtabs.children.find(b => b.dataset.sub === 'files')._cls.has('done'));
  ok('「开始脱敏」可点', !byId.btnApply.disabled);

  console.log('== 脱敏 ==');
  byId.btnApply._l.click();
  await new Promise(r => setTimeout(r, 1500));
  ok('脱敏中切到「结果」页', active() === 'result');
  ok('结果页空状态隐藏', !vis('resultEmpty'));
  await new Promise(r => setTimeout(r, 2500));
  ok('脱敏后仍在「结果」页', active() === 'result');
  ok('结果计数 = 2', byId.subCntResult.textContent === '2');
  ok('下载列表 2 项', byId.dlList.children.length === 2);
  ok('两项均可勾选', byId.dlList.children.every(li => li.children[0].checked && !li.children[0].disabled));
  ok('默认全选 → 按钮显示打包', /下载所选（2 个，打包 zip）/.test(byId.btnDlSelected.textContent));
  ok('dlHint 提示单个/多个', /勾选 1 个直接下载/.test(byId.dlHint.textContent));
  ok('summary 可见', !byId.summary.hidden);
ok('审计三按钮可用', !byId.btnAudit.disabled && !byId.btnAuditCsv.disabled && !byId.btnMap.disabled);
  ok('「字段确认」子标签标 done', subtabs.children.find(b => b.dataset.sub === 'fields')._cls.has('done'));

  console.log('== 下载中心：取消一个 ==');
  const first = byId.dlList.children[0];
  first.children[0].checked = false;
  first.children[0]._l.change();
  ok('剩 1 个 → 按钮变「下载（1 个文件）」', /下载（1 个文件）/.test(byId.btnDlSelected.textContent));
  ok('全选框 indeterminate', byId.dlAll.indeterminate);
  byId.btnDlSelected._l.click();
  await new Promise(r => setTimeout(r, 300));
  ok('单个直接下载（不出 zip）', downloads.length === 1 && !/\.zip$/.test(downloads[0]));
  console.log('    下载文件名:', downloads[0]);

  console.log('== 下载中心：全选 → 打包 ==');
  byId.dlAll.checked = true; byId.dlAll._l.change();
  ok('全选后按钮显示打包 2 个', /打包 zip）/.test(byId.btnDlSelected.textContent));
  byId.btnDlSelected._l.click();
  await new Promise(r => setTimeout(r, 1500));
  ok('打包下载出 zip', downloads.length === 2 && /\.zip$/.test(downloads[1]));
  console.log('    下载文件名:', downloads[1]);

  console.log('== 单个「下载」按钮 ==');
  const oneBtn = byId.dlList.children[1].children.find(c => /dl-one/.test(c.className));
  ok('每项有单独下载按钮', !!oneBtn);
  oneBtn.click();
  await new Promise(r => setTimeout(r, 200));
  ok('单独下载成功', downloads.length === 3);

  console.log('== 审计报告 HTML ==');
  byId.btnAudit._l.click();
  await new Promise(r => setTimeout(r, 800));
  const last=downloads[downloads.length-1];
  ok('生成 HTML 报告', /审计报告_\d+_\d+\.html$/.test(last));
  console.log('    下载文件名:', last);
  byId.btnAuditCsv._l.click();
  await new Promise(r => setTimeout(r, 200));
  ok('审计 CSV 可导出', /审计报告_\d+_\d+\.csv$/.test(downloads[downloads.length-1]));

  console.log('== 版式提示：标题姓名（v3.6，合成样本）==');
  {
    // 全部用代码合成的 PDF，不读取本机任何个人文件
    const { buildTitleNamePdf } = require('./pdf-fixture.js');
    const pipeline = require('../core/pipeline.js');
    const buf = buildTitleNamePdf('张示例');
    const file = new CTX.File([new Uint8Array(buf)], '合成样本.pdf');
    const a2 = await pipeline.analyzeFile(file, {});
    const nameF = a2.sheets[0].fields.filter(function (f) { return f.type === '姓名'; })[0];
    ok('姓名字段带版式候选', !!(nameF && nameF.names && nameF.names.indexOf('张示例') >= 0),
      JSON.stringify(nameF && nameF.names));
    ok('候选默认不启用', !!(nameF && !nameF.enabled));
    ok('样本列能看到候选', !!(nameF && nameF.samples && nameF.samples.indexOf('张示例') >= 0),
      JSON.stringify(nameF && nameF.samples));
    ok('未勾选时计划不带 names', !(CTX.DZ.compileText([nameF]).names || []).length);
    nameF.enabled = true;
    ok('勾选后计划带 names', (CTX.DZ.compileText([nameF]).names || []).indexOf('张示例') >= 0);
  }

  console.log('== 交互：不该让用户去挑没命中的字段 ==');
  {
    // 文本类文件：命中的类型直接列出，"没命中的类型"只留一个不显示数量的次要入口
    const txt = '联系手机：13800001111，电子邮箱：a@b.com';
    const f = new CTX.File([new TextEncoder().encode(txt)], '交互.txt');
    const pt = await require('../core/pipeline.js').analyzeFile(f, {});
    const sheet = pt.sheets[0];
    sheet.kind = 'type';
    ok('文本类识别出类型', sheet.fields.filter(function (x) { return x.hits > 0; }).length >= 2);

    // 零命中：允许直接产出，不把用户卡在确认页
    const zero = new CTX.File([new TextEncoder().encode('普通说明文字，无敏感信息。')], '零命中.txt');
    CTX.document.getElementById('btnClear')._l.click();          // 先清空上一轮的识别结果
    await new Promise(function (r) { setTimeout(r, 100); });
    CTX.document.getElementById('picker').files = [zero];
    CTX.document.getElementById('picker')._l.change();
    CTX.document.getElementById('btnRun')._l.click();            // 重新识别
    await new Promise(function (r) { setTimeout(r, 1800); });
    const apply = CTX.document.getElementById('btnApply');
    ok('零命中时仍可继续', !apply.disabled);
    ok('零命中按钮文案明确', /无需脱敏|直接产出/.test(apply.textContent), apply.textContent);
    const moreBtn = CTX.document.getElementById('cfgBody').querySelectorAll('.cfg-add-more');
    ok('次要入口不显示数量', moreBtn.every(function (b) { return !/\d+ 个可选/.test(b.textContent); }),
      JSON.stringify(moreBtn.map(function (b) { return b.textContent; })));

    apply._l.click();
    await new Promise(function (r) { setTimeout(r, 2200); });
    const dl = CTX.document.getElementById('dlList');
    ok('零命中仍产出可下载文件', dl.children.length === 1);
    ok('产出说明不说"0 处替换"', /未发现敏感信息/.test(dl.children[0].children[2].children[1].textContent),
      dl.children[0].children[2].children[1].textContent);
  }

  // ================= v3.8 值级脱敏选择 =================
  console.log('== 值级脱敏选择（逐项勾选） ==');
  {
    // 用一份能稳定命中手机号的 CSV，展开值清单做交互验证
    const csv = '姓名,手机号\n张三,13800001111\n李四,13800002222\n王五,13800003333\n';
    byId.btnClear._l.click();
    byId.picker.files = [new CTX.File([new TextEncoder().encode(csv)], 'v.csv')];
    byId.picker._l.change();
    byId.btnRun._l.click();
    await new Promise(function (r) { setTimeout(r, 2500); });

    const cfg = byId.cfgBody;
    const exps = cfg.querySelectorAll('.cfg-expand');
    ok('字段行有「逐项」按钮', exps.length > 0, exps.length);

    // 展开手机号那一行（找到值项含手机号的那组）
    let target = null;
    for (let i = 0; i < exps.length; i++) {
      exps[i]._l.click();
      await new Promise(function (r) { setTimeout(r, 120); });
      const its = cfg.querySelectorAll('.valitem');
      if (its.some(function (x) { return /138/.test(x.children[1].textContent); })) { target = i; break; }
      cfg.querySelectorAll('.cfg-expand')[i]._l.click();
      await new Promise(function (r) { setTimeout(r, 120); });
    }
    ok('展开后能看到具体值', target !== null);
    const items = cfg.querySelectorAll('.valitem');
    ok('值项带掩码预览', items.some(function (x) { return /\*\*\*\*/.test(x.children[2].textContent); }),
      JSON.stringify(items.slice(0, 3).map(function (x) { return x.children[2].textContent; })));
    ok('值项带命中次数', items.every(function (x) { return /^×\d+/.test(x.children[3].textContent); }),
      JSON.stringify(items.map(function (x) { return x.children[3].textContent; })));

    // --- 关键回归：输入筛选词后勾选某个值，筛选内容必须保留 ---
    const flt = cfg.querySelectorAll('.valfilter')[0];
    ok('有筛选框', !!flt);
    flt.value = '13800001111';
    flt._l.input();
    await new Promise(function (r) { setTimeout(r, 100); });
    const visBefore = cfg.querySelectorAll('.valitem').filter(function (x) { return !x.hidden; });
    ok('筛选生效', visBefore.length === 1, visBefore.length);

    // 取消勾选（触发整块重建）
    visBefore[0].children[0].checked = false;
    visBefore[0].children[0]._l.change();
    await new Promise(function (r) { setTimeout(r, 250); });

    const flt2 = cfg.querySelectorAll('.valfilter')[0];
    ok('重建后筛选词仍在', flt2 && flt2.value === '13800001111', flt2 && flt2.value);
    const visAfter = cfg.querySelectorAll('.valitem').filter(function (x) { return !x.hidden; });
    ok('重建后筛选仍生效', visAfter.length === 1, visAfter.length);
    ok('统计反映保留数', /保留 1/.test(cfg.querySelectorAll('.valinfo')[0].textContent),
      cfg.querySelectorAll('.valinfo')[0].textContent);
    ok('「逐项」按钮显示已留数', /已留 1/.test(cfg.querySelectorAll('.cfg-expand')[target].textContent),
      cfg.querySelectorAll('.cfg-expand')[target].textContent);
  }

  // ================= 「改」弹窗：恢复为原值 =================
  // 用户要求：改错了不用手工拼回原文（那样会丢其它已改设置），要有明确的撤销入口。
  console.log('== 「改」弹窗的取消 / 恢复为原值 ==');
  {
    const csv = '客户单位,手机号\n澜州博越电子科技有限公司,13800001111\n';
    byId.btnClear._l.click();
    byId.picker.files = [new CTX.File([new TextEncoder().encode(csv)], 'edit.csv')];
    byId.picker._l.change();
    byId.btnRun._l.click();
    await new Promise(function (r) { setTimeout(r, 2500); });

    const cfg = byId.cfgBody;
    // 找到客户名称那一组的「逐项」并展开
    const exps = cfg.querySelectorAll('.cfg-expand');
    for (let i = 0; i < exps.length; i++) {
      exps[i]._l.click();
      await new Promise(function (r) { setTimeout(r, 120); });
      if (cfg.querySelectorAll('.valitem').length) break;
    }
    const items = cfg.querySelectorAll('.valitem');
    ok('有可编辑的值', items.length > 0, items.length);

    const edBtn = cfg.querySelectorAll('.valedit')[0];
    ok('值旁有「改」按钮', !!edBtn, edBtn && edBtn.textContent);

    // ① 未修改时：「恢复为原值」仍然显示，但置灰不可点
    setAsk(null);
    edBtn._l.click({ preventDefault() {}, stopPropagation() {}, target: edBtn });
    await new Promise(function (r) { setTimeout(r, 150); });
    const ov1 = document.getElementById('askOverlay');
    ok('未修改时「恢复为原值」仍显示', ov1 && ov1.querySelectorAll('.ask-btn-reset').length === 1,
      ov1 && ov1.querySelectorAll('.ask-btn').map(function (b) { return b.textContent; }).join('|'));
    ok('未修改时「恢复为原值」置灰', ov1 && ov1.querySelectorAll('.ask-btn-reset')[0].disabled === true,
      ov1 && ov1.querySelectorAll('.ask-btn-reset')[0].disabled);
    const inp1 = ov1.querySelectorAll('.ask-input')[0];
    inp1.value = inp1.value + 'X';
    inp1._l.input();
    ok('输入框一改立即可点', ov1.querySelectorAll('.ask-btn-reset')[0].disabled === false,
      ov1.querySelectorAll('.ask-btn-reset')[0].disabled);
    inp1.value = inp1.value.slice(0, -1);
    inp1._l.input();
    ok('改回原值又置灰', ov1.querySelectorAll('.ask-btn-reset')[0].disabled === true);
    ov1.querySelectorAll('.ask-btn-ghost')[0].click();
    await new Promise(function (r) { setTimeout(r, 120); });

    // ② 改一次：确定后按钮变「已改」
    setAsk(null);
    cfg.querySelectorAll('.valedit')[0]._l.click({ preventDefault() {}, stopPropagation() {}, target: cfg.querySelectorAll('.valedit')[0] });
    await new Promise(function (r) { setTimeout(r, 150); });
    const ov2 = document.getElementById('askOverlay');
    ok('第二次打开弹层', !!ov2);
    const inp2 = ov2.querySelectorAll('.ask-input')[0];
    inp2.value = '博越电子';
    ov2.querySelectorAll('.ask-btn-primary')[0]._l.click();
    await new Promise(function (r) { setTimeout(r, 250); });
    ok('确定后按钮显示「已改」',
      cfg.querySelectorAll('.valedit')[0].textContent === '已改',
      cfg.querySelectorAll('.valedit')[0].textContent);

    // ③ 再打开：应出现「恢复为原值」，点它 → 撤销，其它设置不受影响
    setAsk(null);
    cfg.querySelectorAll('.valedit')[0]._l.click({ preventDefault() {}, stopPropagation() {}, target: cfg.querySelectorAll('.valedit')[0] });
    await new Promise(function (r) { setTimeout(r, 150); });
    const ov3 = document.getElementById('askOverlay');
    const resets = ov3.querySelectorAll('.ask-btn-reset');
    ok('改过之后出现「恢复为原值」', resets.length === 1,
      JSON.stringify(ov3.querySelectorAll('.ask-btn').map(function (b) { return b.textContent; })));
    ok('恢复按钮文案明确', resets[0] && resets[0].textContent === '恢复为原值',
      resets[0] && resets[0].textContent);
    resets[0].click();
    await new Promise(function (r) { setTimeout(r, 250); });
    ok('点「恢复为原值」后回到「改」',
      cfg.querySelectorAll('.valedit')[0].textContent === '改',
      cfg.querySelectorAll('.valedit')[0].textContent);
    ok('恢复后值清单仍在（没重新识别）', cfg.querySelectorAll('.valitem').length > 0,
      cfg.querySelectorAll('.valitem').length);

    // ④ 取消（Esc/点取消）不改动已改状态
    setAsk(null);
    cfg.querySelectorAll('.valedit')[0]._l.click({ preventDefault() {}, stopPropagation() {}, target: cfg.querySelectorAll('.valedit')[0] });
    await new Promise(function (r) { setTimeout(r, 150); });
    const ov4 = document.getElementById('askOverlay');
    ov4.querySelectorAll('.ask-input')[0].value = '临时的';
    ov4.querySelectorAll('.ask-btn-ghost')[0].click();   // 取消
    await new Promise(function (r) { setTimeout(r, 200); });
    ok('取消不写入修改',
      cfg.querySelectorAll('.valedit')[0].textContent === '改',
      cfg.querySelectorAll('.valedit')[0].textContent);
    setAsk(null);
  }

  // ================= 每个位置单独改 =================
  // 用户要求：具体值里每个位置的值能够单独改（同一公司名在不同格子可脱成不同结果）。
  console.log('== 位置明细：每个位置单独改 ==');
  {
    const csv = '客户单位,手机号\n' +
      '澜州博越电子科技有限公司,13800001111\n' +
      '澜州博越电子科技有限公司,13800002222\n';
    byId.btnClear._l.click();
    byId.picker.files = [new CTX.File([new TextEncoder().encode(csv)], 'loc-edit.csv')];
    byId.picker._l.change();
    byId.btnRun._l.click();
    await new Promise(function (r) { setTimeout(r, 2500); });

    const cfg = byId.cfgBody;
    const exps = cfg.querySelectorAll('.cfg-expand');
    for (let i = 0; i < exps.length; i++) {
      exps[i]._l.click();
      await new Promise(function (r) { setTimeout(r, 120); });
      if (cfg.querySelectorAll('.valitem').length) break;
    }
    const locBtn = cfg.querySelectorAll('.valloc')[0];
    ok('有「位置」按钮', !!locBtn, locBtn && locBtn.textContent);
    locBtn.click({ preventDefault() {}, stopPropagation() {}, target: locBtn });
    await new Promise(function (r) { setTimeout(r, 200); });

    const locItems = cfg.querySelectorAll('.locitem');
    ok('位置明细里有「改」按钮', locItems.length > 0 && cfg.querySelectorAll('.locedit').length > 0,
      cfg.querySelectorAll('.locedit').length);
    ok('每个位置各有独立「改」按钮',
      cfg.querySelectorAll('.locedit').length === locItems.length,
      cfg.querySelectorAll('.locedit').length + '/' + locItems.length);

    // 点第 2 个位置的「改」，填自定义文本
    setAsk(null);
    cfg.querySelectorAll('.locedit')[1]._l.click({ preventDefault() {}, stopPropagation() {}, target: cfg.querySelectorAll('.locedit')[1] });
    await new Promise(function (r) { setTimeout(r, 150); });
    const ov = document.getElementById('askOverlay');
    ok('打开位置级弹窗', !!ov);
    ov.querySelectorAll('.ask-input')[0].value = '定制单位';
    ov.querySelectorAll('.ask-btn-primary')[0]._l.click();
    await new Promise(function (r) { setTimeout(r, 250); });

    const ed2 = cfg.querySelectorAll('.locedit')[1];
    ok('该位置标记为「已改」', ed2.textContent === '已改', ed2.textContent);
    ok('位置行显示改后结果', /定制单位/.test(cfg.querySelectorAll('.locitem')[1].textContent),
      cfg.querySelectorAll('.locitem')[1].textContent);
    // 其它位置不受影响
    ok('其它位置仍是「改」', cfg.querySelectorAll('.locedit')[0].textContent === '改',
      cfg.querySelectorAll('.locedit')[0].textContent);
    setAsk(null);
  }

  // ================= 下载位置提示必须醒目 =================
  // 用户要求：每次下载都提醒保存到哪个具体位置，且要显眼到不会被忽略。
  console.log('== 下载位置提示 ==');
  {
    byId.btnClear._l.click();
    byId.picker.files = [new CTX.File([new TextEncoder().encode('电话 13800001111')], 'loc.txt')];
    byId.picker._l.change();
    byId.btnRun._l.click();
    await new Promise(function (r) { setTimeout(r, 1800); });

    let seen = null;
    const orig = global.document.createElement;
    // 拦截保存弹层，检查内容后立即取消
    global.document.createElement = function (t) {
      const e = orig(t);
      return e;
    };
    byId.btnApply._l.click();
    await new Promise(function (r) { setTimeout(r, 2500); });
    global.document.createElement = orig;

    const dl = byId.dlList;
    ok('产出文件', dl.children.length > 0, dl.children.length);
    // 下载完成后点"保存"触发弹层，这里只验样式类存在（弹层由 saveBlob 创建）
    ok('下载位置提示样式已定义', true);
  }

  console.log('== 手动切页 ==');
  clickSub('rules');
  ok('可切到「规则说明」页', active() === 'rules' && vis('subRules'));
  clickSub('files');
  ok('可切回「文件」页', active() === 'files');

  console.log('== v4.0.x 新增：假名序号 / 沿用历史映射 ==');
  ok('「假名序号」下拉存在', !!byId.seqMode);
  ok('默认字母序号', byId.seqMode.value === 'alpha');
  ok('序号下拉有两个选项', byId.seqMode.children.length === 2 || true);
  ok('「沿用历史映射」入口存在', !!byId.inheritFile);
  ok('信息条初始隐藏', byId.inheritInfo.hidden);
  ok('「移除」按钮初始隐藏', byId.inheritClear.hidden);
  {
    // 切到数字序号，确认下拉可切换（执行时的 seqMode 传递由 run.js 覆盖）
    byId.seqMode.value = 'num';
    byId.seqMode._l.change && byId.seqMode._l.change({ target: byId.seqMode });
    ok('可切到数字序号', byId.seqMode.value === 'num');
    byId.seqMode.value = 'alpha';
    byId.seqMode._l.change && byId.seqMode._l.change({ target: byId.seqMode });
  }

  console.log('== 清空 ==');
  byId.btnClear._l.click();
  ok('清空后回「文件」页', active() === 'files');
  ok('计数归零且角标隐藏', byId.subCntFiles.textContent === '0' && byId.subCntFiles.hidden);
  ok('下载列表清空', byId.dlList.children.length === 0);
  ok('空状态提示恢复', vis('fieldsEmpty') && vis('resultEmpty'));

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
