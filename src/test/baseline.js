// baseline.js —— 用「识别 → 建议配置 → 执行」跑一遍 samples，输出验收基线
//
//   node test/baseline.js         # 跳过 04-编码（GBK 文件用 UTF-8 读会乱码）
//   node test/baseline.js --gbk   # 连 04-编码 一起跑（仍按 utf-8，仅供对照）
//
// 输出：逐文件的「识别项 / 命中处」、合计、类型分布、12 类命中情况。
// 改了识别或规则后跑一遍，和 README / 测试数据说明.md 里的基线数字对一下。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DZ = Object.assign({},
  require(path.join(ROOT, 'core/rules.js')),
  require(path.join(ROOT, 'core/mapper.js')),
  require(path.join(ROOT, 'core/text.js')),
  require(path.join(ROOT, 'core/table.js')),
  require(path.join(ROOT, 'core/zip.js')),
  require(path.join(ROOT, 'core/xlsx.js')),
  require(path.join(ROOT, 'core/profile.js')),
  require(path.join(ROOT, 'core/pipeline.js'))
);

function walk(dir, out) {
  out = out || [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const skipGbk = process.argv.indexOf('--gbk') < 0;

(async function () {
  const files = walk(path.join(ROOT, 'samples')).filter(function (f) {
    return !(skipGbk && f.indexOf('04-编码') >= 0);
  });
  const mapper = new DZ.Mapper();
  let ok = 0, blocked = 0, bad = 0, fields = 0;
  const rows = [];

  for (const f of files) {
    const name = path.basename(f);
    const buf = fs.readFileSync(f);
    const file = new File([buf], name, { type: 'application/octet-stream' });
    let line = { name: name, n: 0, hits: 0, note: '' };
    try {
      const a = await DZ.analyzeFile(file, { encoding: 'utf-8' });
      const plan = {};
      if (a.kind === 'text') {
        const ct = DZ.compileText(a.sheets[0].fields);
        Object.assign(plan, { types: ct.types });
        line.n = ct.types.length;
        fields += ct.types.length;
        if (!ct.types.length) { rows.push(line); continue; }
      } else {
        plan.sheets = {};
        a.sheets.forEach(function (s) {
          plan.sheets[s.key] = DZ.compileSheet(s.fields, s.headerRow);
          line.n += s.fields.filter(function (x) { return x.enabled && x.type !== DZ.NO_MASK; }).length;
        });
        fields += line.n;
        if (!line.n) { rows.push(line); continue; }
      }
      const res = await DZ.processFile(file, { mapper: mapper, encoding: 'utf-8', plan: plan });
      line.hits = res.hits;
      ok += 1;
    } catch (e) {
      if (e.code === 'BLOCKED') { blocked += 1; line.note = 'BLOCKED'; }
      else { bad += 1; line.note = 'ERR ' + e.message; }
    }
    rows.push(line);
  }

  rows.forEach(function (r) {
    console.log(String(r.n).padStart(3) + ' 项 ' + String(r.hits).padStart(4) + ' 处  ' + r.name + (r.note ? '  [' + r.note + ']' : ''));
  });
  console.log('---');
  console.log('文件 ' + files.length + ' / 成功 ' + ok + ' / 阻断 ' + blocked + ' / 失败 ' + bad);
  console.log('勾选字段合计 ' + fields);
  console.log('命中总数 ' + mapper.totalHits() + ' / 映射条目 ' + mapper.records.size + ' / 结论 ' + mapper.verdict());
  const byType = Array.from(mapper.statsByType()).sort(function (a, b) { return b[1] - a[1]; });
  console.log('类型分布 ' + byType.map(function (p) { return p[0] + ' ' + p[1]; }).join(' · '));
  console.log('12 类 ' + mapper.auditRows().map(function (r) { return r.no + ':' + r.count; }).join(' '));
})();
