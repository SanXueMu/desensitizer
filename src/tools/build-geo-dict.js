#!/usr/bin/env node
/**
 * build-geo-dict.js —— 生成全国乡镇/街道级地名词表 core/geo-dict.js
 *
 * 数据源：国家统计局《统计用区划代码和城乡划分代码》2023 年版（最后公开版本），
 *         经 npm 包 china-division@2.7.0 发布（modood/Administrative-divisions-of-China）。
 *         GitHub 在本机不可达，从 npmmirror 镜像拉取并校验 sha512 integrity。
 *
 * 为什么需要清洗（实测 2026-12-04，用 src/samples 29288 字样本跑裸词表）：
 *   - 裸词表在样本里命中 55 次，**几乎没有一个是真地名**：
 *     工业园区×4、第一/第二/第三、计划、流水、工业……全是普通词
 *   - "王五镇"撞测试人名"王五"；"南京/北京"是 RE_CITY 的职责
 *   - 两字地名 28465 个，姓氏开头 40%、方位/数字/通用字开头 29%
 *   所以词表只解决"认得出"，**必须配合上下文约束**才敢用（见 text.js maskPlace）。
 *
 * 清洗规则（见 clean()）：
 *   1. 剥行政后缀（街道/镇/乡/苏木/民族乡/办事处/地区办事处）
 *   2. 长度 2-6 字
 *   3. 剔除含实体词的（公司/有限/园区/开发区/农场/片区…）——这些是单位名不是地名
 *   4. 剔除与地级市/省份同名的（那是 RE_CITY / RE_PROV 的职责，避免打架）
 *
 * 用法：node tools/build-geo-dict.js [streets.json 路径]
 *   不给路径时自动从 npmmirror 下载到 /tmp。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'core', 'geo-dict.js');
const MIRROR = 'https://registry.npmmirror.com/china-division/2.7.0/files/dist/streets.json';
// 与镜像 meta 的 integrity 字段一致（sha512 base64）
const INTEGRITY = 'RD9HUuW3KsMC5iAsetmQTmbKgD+Py+YzneQ0rS08RQQ9Od6dw5oDvkMFhg98W/VYtGCP8rv7qo445TUxmvuUUQ==';

function fetchJson(url) {
  return new Promise(function (resolve, reject) {
    https.get(url, function (res) {
      if (res.statusCode !== 200) { reject(new Error('HTTP ' + res.statusCode)); res.resume(); return; }
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () { resolve(Buffer.concat(chunks)); });
    }).on('error', reject);
  });
}

const SUFFIX_RE = /(街道|镇|乡|苏木|民族乡|办事处|地区办事处)$/;
// 含这些词的是"类似乡级单位"（农场/开发区/工业园区…），不是地名，是单位/区域名
const ENTITY_RE = /公司|有限|集团|园区|开发区|工业区|产业园|科技园|片区|组团|试验区|示范区|景区|农场|林场|牧场|矿区|管理区|新区|地区$|农场|垦区|监狱|劳教所|部队|兵团|林场|良种场|种畜场|园艺场|渔场|盐场|华侨|水库|枢纽|工程|管理局|管理处|管委会|办事处$/;

function clean(streets, cityNames, provNames) {
  const seen = new Map();          // bare -> { full, code, freq }
  for (const s of streets) {
    const full = String(s.name || '');
    const bare = full.replace(SUFFIX_RE, '');
    if (bare.length < 2 || bare.length > 6) continue;
    if (ENTITY_RE.test(bare)) continue;
    if (cityNames.has(bare) || provNames.has(bare)) continue;
    const prev = seen.get(bare);
    if (prev) { prev.freq += 1; prev.alt.push(full); }
    else seen.set(bare, { bare: bare, full: full, code: s.code, freq: 1, alt: [full] });
  }
  return Array.from(seen.values());
}

async function main() {
  let buf;
  if (process.argv[2]) buf = fs.readFileSync(process.argv[2]);
  else {
    process.stderr.write('下载 ' + MIRROR + ' …\n');
    buf = await fetchJson(MIRROR);
  }
  const got = crypto.createHash('sha512').update(buf).digest('base64');
  if (got !== INTEGRITY) throw new Error('sha512 校验失败：' + got);
  const streets = JSON.parse(buf.toString('utf8'));

  // 读现有省市词表（rules.js 是 UMD，可直接 require）
  const rules = require(path.join(ROOT, 'core', 'rules.js'));
  const cityNames = rules.CITY_NAMES;
  const provNames = new Set();
  rules.ALIAS2PROV.forEach(function (_f, k) { provNames.add(k); });

  const list = clean(streets, cityNames, provNames).sort(function (a, b) {
    return a.bare < b.bare ? -1 : a.bare > b.bare ? 1 : 0;
  });

  // 产物：按长度分组的紧凑字符串。运行时用 Set.has() 查，不建正则（4 万词的正则会卡）。
  const byLen = {};
  list.forEach(function (e) { (byLen[e.bare.length] = byLen[e.bare.length] || []).push(e.bare); });
  const lens = Object.keys(byLen).map(Number).sort();
  let src = '/**\n';
  src += ' * geo-dict.js —— 全国乡镇/街道级地名词表（生成物，勿手改）\n';
  src += ' *\n';
  src += ' * 数据：国家统计局统计用区划代码 2023（china-division@2.7.0，sha512 已校验）\n';
  src += ' * 生成：node tools/build-geo-dict.js\n';
  src += ' * 条目：' + list.length + ' 个去重地名\n';
  src += ' * 约束：本词表只负责"认得出"，**匹配必须带上下文**（行政后缀或场所通用词），\n';
  src += ' *       裸词在普通文本里误伤极多（见 tools/build-geo-dict.js 头注释）。\n';
  src += ' */\n';
  src += "(function (root, factory) {\n";
  src += "  const mod = factory();\n";
  src += "  if (typeof module === 'object' && module.exports) module.exports = mod;\n";
  src += "  else Object.assign((root.DZ = root.DZ || {}), mod);\n";
  src += "})(typeof globalThis !== 'undefined' ? globalThis : this, function () {\n";
  src += "  'use strict';\n";
  src += "  const BY_LEN = {\n";
  lens.forEach(function (n) {
    src += '    ' + n + ': ' + JSON.stringify(byLen[n].join(' ')) + ',\n';
  });
  src += "  };\n";
  src += "  const SET = new Set();\n";
  src += "  Object.keys(BY_LEN).forEach(function (k) { BY_LEN[k].split(' ').forEach(function (w) { SET.add(w); }); });\n";
  src += "  return { PLACE_NAMES: SET, PLACE_BY_LEN: BY_LEN, PLACE_COUNT: SET.size };\n";
  src += "});\n";
  fs.writeFileSync(OUT, src);

  console.log('写出 ' + path.relative(process.cwd(), OUT) + '  ' + list.length + ' 条  ' + fs.statSync(OUT).size + ' 字节');
  lens.forEach(function (n) { console.log('  ' + n + ' 字: ' + byLen[n].length); });
  const probe = ['苏稽', '东华门', '朝阳', '建设', '第一', '计划', '王五', '南京'];
  probe.forEach(function (p) { console.log('  ' + p + ': ' + (list.some(function (e) { return e.bare === p; }) ? '在' : '不在')); });
}

main().catch(function (e) { console.error(e); process.exit(1); });
