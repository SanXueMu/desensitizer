/**
 * test/secretbox.js —— 密钥原文加密封存与口令还原
 *
 *   node test/secretbox.js
 *
 * 覆盖：封存开关、密文格式、口令校验、篡改检测、端到端还原、多密钥歧义。
 * 依赖 Node 18+ 的 globalThis.crypto（PBKDF2 / AES-GCM）。
 */
'use strict';

const path = require('path');

const core = path.join(__dirname, '..', 'core');
const { Mapper } = require(path.join(core, 'mapper.js'));
const { processText } = require(path.join(core, 'text.js'));
const R = require(path.join(core, 'restore.js'));
const box = require(path.join(core, 'secretbox.js'));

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

const PASS = 'unit-test-pass-2026';
const SRC = '联系人孙七，系统登录账号 audit_01，临时口令 password=Audit@2026。';

(async function () {

  // ---------------------------------------------------------------- 1. 开关行为
  {
    const off = new Mapper();
    processText(SRC, off);
    const offCsv = off.toCSV();
    ok('开关-默认关闭时不产密文', offCsv.indexOf('ENCv1.') < 0);
    ok('开关-默认关闭时记占位说明', offCsv.indexOf('按策略不记录原文') >= 0);

    const on = new Mapper({ sealSecret: true });
    processText(SRC, on);
    const onCsv = on.toCSV();
    ok('开关-开启后原文暂存待封存', onCsv.indexOf('Audit@2026') >= 0, '封存前应是明文');
  }

  // ---------------------------------------------------------------- 2. 封存
  const m = new Mapper({ sealSecret: true });
  const masked = processText(SRC, m);
  const n = await box.sealMapper(m, PASS);
  const csv = m.toCSV();

  eq('封存-条数', n, 1);
  ok('封存-映射表含密文', csv.indexOf('ENCv1.') >= 0);
  ok('封存-映射表不含明文密码', csv.indexOf('Audit@2026') < 0);
  ok('封存-密文格式四段', /ENCv1\.\d+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+/.test(csv));
  ok('封存-反复调用不重复加密', (await box.sealMapper(m, PASS)) === 0);

  // 同批多条密钥共用 salt，但 IV 必须各不相同
  {
    const m2 = new Mapper({ sealSecret: true });
    processText('password=aaaa1111，api_key=bbbb2222', m2);
    await box.sealMapper(m2, PASS);
    const ivs = [];
    m2.toCSV().split('\r\n').forEach(function (line) {
      const hit = line.match(/ENCv1\.\d+\.([A-Za-z0-9+/=]+)\.([A-Za-z0-9+/=]+)\./);
      if (hit) ivs.push(hit[1] + '|' + hit[2]);
    });
    eq('封存-两条密文', ivs.length, 2);
    ok('封存-IV 各不相同', ivs[0] !== ivs[1]);
    const salts = ivs.map(function (x) { return x.split('|')[0]; });
    eq('封存-同批共用 salt', salts[0], salts[1]);
  }

  // ---------------------------------------------------------------- 3. 口令校验
  {
    const entries = R.parseMappingCSV(csv).entries;
    eq('口令-密文条目数', box.countSealed(entries), 1);

    const bad = await box.openEntries(entries, 'totally-wrong-pass');
    eq('口令-错误口令解出数', bad.opened, 0);
    eq('口令-错误口令失败数', bad.failed.length, 1);
    ok('口令-错误提示', /口令不正确/.test(bad.failed[0].error), bad.failed[0].error);

    const good = await box.openEntries(entries, PASS);
    eq('口令-正确口令解出数', good.opened, 1);
    eq('口令-正确口令无失败', good.failed.length, 0);

    let shortErr = '';
    try { await box.sealMapper(new Mapper({ sealSecret: true }), '123'); }
    catch (e) { shortErr = e.message; }
    ok('口令-短口令被拒', /至少/.test(shortErr), shortErr);
  }

  // ---------------------------------------------------------------- 4. 篡改检测
  {
    const entries = R.parseMappingCSV(csv).entries;
    const tampered = entries.map(function (e) { return Object.assign({}, e); });
    const t = tampered[0].original;
    tampered[0].original = t.slice(0, -2) + (t.slice(-2) === 'AA' ? 'BB' : 'AA');

    const r = await box.openEntries(tampered, PASS);
    eq('篡改-解出数', r.opened, 0);
    ok('篡改-被认证拒绝', r.failed.length === 1 && /口令不正确|改动/.test(r.failed[0].error));
  }

  // ---------------------------------------------------------------- 5. 端到端还原
  {
    ok('端到端-脱敏件含 ***', masked.indexOf('password=***') >= 0, masked);
    const entries = R.parseMappingCSV(csv).entries;
    const opened = await box.openEntries(entries, PASS);
    const restorer = R.buildRestorer(opened.entries);
    const back = R.restorePlain(masked, restorer);
    eq('端到端-逐字还原', back.text, SRC);
    ok('端到端-密码回到原文', back.text.indexOf('Audit@2026') >= 0, back.text);
    ok('端到端-姓名同时还原', back.text.indexOf('孙七') >= 0, back.text);
  }

  // ---------------------------------------------------------------- 6. 多密钥歧义
  {
    // 多个密钥脱敏后都是 ***，还原时无法区分 → 必须按歧义处理，宁缺勿错
    const m3 = new Mapper({ sealSecret: true });
    const src3 = 'password=aaaa1111，api_key=bbbb2222';
    const masked3 = processText(src3, m3);
    await box.sealMapper(m3, PASS);
    const opened = await box.openEntries(R.parseMappingCSV(m3.toCSV()).entries, PASS);
    const restorer = R.buildRestorer(opened.entries);

    eq('多密钥-全部解密', opened.opened, 2);
    eq('多密钥-落入歧义组', restorer.ambiguous.length, 1);
    eq('多密钥-无可还原条目', restorer.unique.length, 0);

    const back = R.restorePlain(masked3, restorer);
    eq('多密钥-不猜（保持原样）', back.text, masked3);
  }

  // ---------------------------------------------------------------- 7. 互不影响
  {
    // 同一份映射表里既有加密的密钥，也有普通字段，后者不因口令错而失效
    const entries = R.parseMappingCSV(csv).entries;
    const bad = await box.openEntries(entries, 'wrong-pass');
    const restorer = R.buildRestorer(bad.entries);
    const back = R.restorePlain(masked, restorer);
    ok('混合-口令错时普通字段仍还原', back.text.indexOf('孙七') >= 0, back.text);
    ok('混合-口令错时密码保持 ***', back.text.indexOf('password=***') >= 0, back.text);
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
  console.log('密钥封存测试：通过 ' + pass + ' / ' + (pass + fail) + (fail ? '，存在失败' : '，全部通过'));
  process.exit(fail ? 1 : 0);
})();
