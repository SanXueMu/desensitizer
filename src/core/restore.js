/**
 * restore.js —— 依据映射表 CSV 还原脱敏字段
 *
 * 定位：不需要任务记录、不需要加密容器，直接吃工具导出的
 *      「脱敏对应关系表.csv」，把文件里的脱敏值换回原文。
 *
 * 三个必须守住的约束：
 *   1. 单趟替换。逐条 split/join 会产生级联污染（客户A 先换成张三，
 *      客户AA 就变成 张三A 再也匹配不到）。
 *   2. 长度降序。JS 正则的 alternation 是「顺序优先」而非最长匹配，
 *      长假名不排在前面，客户AA 会被当成 客户A + A。
 *   3. 不加边界断言。脱敏时 text.js 的 GUARD 用 (?![\u4e00-\u9fa5])
 *      避免误伤，但还原时必须能匹配 客户A公司 里的 客户A。
 *
 * 另有一条产品原则：宁缺勿错。同一脱敏值对应多个原文时（掩码碰撞），
 * 默认保留原样，交给人确认，绝不猜。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? { table: require('./table.js'), zip: require('./zip.js') }
      : { table: (root.DZ = root.DZ || {}), zip: (root.DZ = root.DZ || {}) }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const table = deps.table;
  const zip = deps.zip;

  /** 这些类型按策略不保留原文，永远不参与还原 */
  const NEVER = { '密钥/口令': 1, '国家秘密标识': 1, '影像/生物识别': 1 };

  const COL = {
    type: ['信息类型', '类型', '字段类型'],
    original: ['原始值', '原文', '原始内容'],
    masked: ['脱敏值', '脱敏后', '替换值'],
    count: ['出现次数', '次数', '命中次数'],
  };

  function findCol(header, names) {
    for (let i = 0; i < names.length; i++) {
      const idx = header.indexOf(names[i]);
      if (idx >= 0) return idx;
    }
    return -1;
  }

  // ------------------------------------------------------------------
  // 1. 解析映射表 CSV
  // ------------------------------------------------------------------

  /**
   * @param {string} text 映射表 CSV 原文
   * @returns {{entries:Array, header:Array, skippedRows:number}}
   */
  function parseMappingCSV(text) {
    let s = String(text == null ? '' : text);
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);

    const rows = table.parseDelimited(s, ',');
    if (!rows.length) return { entries: [], header: [], skippedRows: 0 };

    const header = rows[0].map(function (c) { return String(c == null ? '' : c).trim(); });
    let iType = findCol(header, COL.type);
    let iOrig = findCol(header, COL.original);
    let iMask = findCol(header, COL.masked);
    let iCnt = findCol(header, COL.count);

    // 表头对不上时按 v3.0 固定列序回退：序号/类别/类型/等级/原始值/脱敏值/规则/次数/路径
    if (iOrig < 0 || iMask < 0) {
      iType = 2; iOrig = 4; iMask = 5; iCnt = 7;
    }

    const entries = [];
    let skipped = 0;
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!row || !row.length) continue;
      // v4.0.x：表尾的「处理参数」行是元数据，不是映射条目（meta 由 parseMappingMeta 单独提取）
      if (String(row[0] == null ? '' : row[0]).trim() === '处理参数') continue;
      const type = String(row[iType] == null ? '' : row[iType]).trim();
      const original = String(row[iOrig] == null ? '' : row[iOrig]);
      const masked = String(row[iMask] == null ? '' : row[iMask]);
      if (!original && !masked) { skipped++; continue; }
      entries.push({
        type: type,
        original: original,
        masked: masked,
        count: parseInt(row[iCnt], 10) || 0,
      });
    }
    return { entries: entries, header: header, skippedRows: skipped, meta: parseMappingMeta(rows) };
  }

  /**
   * v4.0.x：从映射表的「处理参数」行提取脱敏模式（姓名=/归属地=/序号=）。
   * 沿用历史映射时必须模式一致，否则同一原文会得到不同假名，还原必错。
   * 老版本映射表没有这一行 → meta 为空对象，由调用方决定是否放行。
   */
  function parseMappingMeta(rows) {
    const meta = {};
    if (!rows || !rows.length) return meta;
    for (let r = 0; r < Math.min(rows.length, 60); r++) {
      const row = rows[r];
      if (!row || !row.length) continue;
      if (String(row[0] == null ? '' : row[0]).trim() !== '处理参数') continue;
      const s = String(row[1] == null ? '' : row[1]);
      const m1 = /姓名=(\S+?)(?:；|$)/.exec(s);
      const m2 = /归属地=(\S+?)(?:；|$)/.exec(s);
      const m3 = /序号=(数字|字母)/.exec(s);
      if (m1) meta.nameMode = m1[1];
      if (m2) meta.geoMode = m2[1];
      if (m3) meta.seqMode = m3[1] === '数字' ? 'num' : 'alpha';
      break;
    }
    return meta;
  }

  // ------------------------------------------------------------------
  // 2. 分类：可还原 / 歧义 / 不可还原
  // ------------------------------------------------------------------

  function skipReason(e) {
    // 已用口令解出原文的密钥条目：类型本身虽然属于「不保留原文」，
    // 但此刻原文就在手上，应当放行参与还原。
    // 仍要过 masked === '***' 之后的冲突判定——多条密钥共用 *** 时会落进歧义组。
    if (e.decrypted) {
      if (!e.original) return '字段缺失';
      return null;
    }
    if (NEVER[e.type]) return '类型不保留原文';
    if (!e.original || !e.masked) return '字段缺失';
    if (e.original === e.masked) return '原文与脱敏值相同';
    if (e.masked === '***') return '整段遮蔽';
    if (/^\[已移除/.test(e.masked)) return '内容已移除';
    if (/按策略不记录原文/.test(e.original)) return '按策略不记录原文';
    if (e.original.length > 2000) return '原值过长';
    return null;
  }

  /**
   * 按脱敏值分组。同一脱敏值对应多个不同原文时即为歧义（掩码碰撞）。
   * @returns {{unique:Array, ambiguous:Array, skipped:Array, byMasked:Map}}
   */
  function classify(entries) {
    // masked -> Map(original -> type)，用 Map 保证 original 与 type 一一对应
    const byMasked = new Map();
    const skipped = [];

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const why = skipReason(e);
      if (why) { skipped.push({ entry: e, reason: why }); continue; }

      let g = byMasked.get(e.masked);
      if (!g) { g = { items: new Map(), count: 0 }; byMasked.set(e.masked, g); }
      if (!g.items.has(e.original)) g.items.set(e.original, e.type);
      g.count += e.count || 1;
    }

    const unique = [];
    const ambiguous = [];
    byMasked.forEach(function (g, masked) {
      if (g.items.size === 1) {
        const only = g.items.entries().next().value;
        unique.push({ masked: masked, original: only[0], type: only[1], count: g.count });
      } else {
        const candidates = [];
        g.items.forEach(function (type, original) {
          candidates.push({ original: original, type: type });
        });
        ambiguous.push({ masked: masked, candidates: candidates, count: g.count });
      }
    });

    // 长的排前面：正则是顺序优先，必须靠这个保证最长匹配
    unique.sort(function (a, b) {
      return b.masked.length - a.masked.length ||
        (a.masked < b.masked ? -1 : a.masked > b.masked ? 1 : 0);
    });
    ambiguous.sort(function (a, b) { return b.count - a.count; });

    return { unique: unique, ambiguous: ambiguous, skipped: skipped, byMasked: byMasked };
  }

  // ------------------------------------------------------------------
  // 3. 构建匹配器
  // ------------------------------------------------------------------

  const RE_LIMIT = 20000;   // 超过此数量给调用方一个提示

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // 上下文线索：地址整段与省份片段会撞在同一个脱敏值上（如「省份B」既可
  // 能是「北京市」，也可能是「北京市朝阳区建国路1号」），此时按紧邻的
  // 提示词判断该用哪一个。没有提示词就不猜，保留原样。
  const CTX_ADDR = /(地址|住址|住所|所在地|地点|位置)[\s：:＝=]*$/;
  const CTX_PROV = /(省份|所属省|归属省|所在省|省公司|开户省)[\s：:＝=]*$/;
  const CTX_CITY = /(地市|城市|归属地市|所属地市|本地网|开户市)[\s：:＝=]*$/;

  function pickByContext(candidates, before) {
    function find(type) {
      for (let i = 0; i < candidates.length; i++) {
        if (candidates[i].type === type) return candidates[i].original;
      }
      return null;
    }
    if (CTX_ADDR.test(before)) { const v = find('地址'); if (v !== null) return v; }
    if (CTX_PROV.test(before)) { const v = find('省份'); if (v !== null) return v; }
    if (CTX_CITY.test(before)) { const v = find('地市'); if (v !== null) return v; }
    return null;
  }

  /**
   * 构建匹配器。
   * dict 里每个键对应 {fixed} 或 {candidates, types}：
   *   fixed       —— 一对一，直接换
   *   candidates  —— 有歧义，按上下文决定；判不出来就原样返回
   */
  function buildRestorer(entries, opt) {
    opt = opt || {};
    const cls = classify(entries);
    const dict = new Map();
    const masks = [];

    for (let i = 0; i < cls.unique.length; i++) {
      const u = cls.unique[i];
      dict.set(u.masked, { fixed: u.original });
      masks.push(u.masked);
    }
    for (let i = 0; i < cls.ambiguous.length; i++) {
      const a = cls.ambiguous[i];
      dict.set(a.masked, { candidates: a.candidates });
      masks.push(a.masked);
    }

    // 全局按长度降序：unique 与 ambiguous 混在一起也必须遵守，
    // 否则 省份A地市A 会被 省份A 抢先切走。
    masks.sort(function (x, y) {
      return y.length - x.length || (x < y ? -1 : x > y ? 1 : 0);
    });

    const restorer = {
      dict: dict,
      re: masks.length
        ? new RegExp(masks.map(escapeRegExp).join('|'), 'g')
        : null,
      unique: cls.unique,
      ambiguous: cls.ambiguous,
      skipped: cls.skipped,
      warnings: [],
    };

    if (cls.unique.length > RE_LIMIT) {
      restorer.warnings.push(
        '可还原条目 ' + cls.unique.length + ' 条，超过 ' + RE_LIMIT +
        ' 条后替换会明显变慢，建议按业务分批处理。'
      );
    }
    if (cls.ambiguous.length) {
      restorer.warnings.push(
        '有 ' + cls.ambiguous.length + ' 个脱敏值对应多个原文（掩码碰撞），' +
        '仅在有明确上下文时还原，否则保留原样。'
      );
    }
    return restorer;
  }

  // ------------------------------------------------------------------
  // 4. 还原
  // ------------------------------------------------------------------

  /**
   * @returns {{text:string, hits:number, touched:Object}}
   */
  function restoreText(text, restorer) {
    if (!restorer || !restorer.re || text == null || text === '') {
      return { text: text == null ? '' : text, hits: 0, contextual: 0, touched: Object.create(null) };
    }
    const s = String(text);
    let hits = 0;
    let contextual = 0;
    const touched = Object.create(null);

    const out = s.replace(restorer.re, function (m) {
      const g = restorer.dict.get(m);
      if (!g) return m;

      let v;
      if (g.fixed !== undefined) {
        v = g.fixed;
      } else {
        // 无捕获组的 replace 回调：arguments = [match, offset, string]
        const offset = arguments[arguments.length - 2];
        const before = s.slice(Math.max(0, offset - 16), offset);
        v = pickByContext(g.candidates, before);
        if (v === null) return m;          // 上下文也判不出来，保留原样
        contextual++;
      }

      hits++;
      touched[m] = (touched[m] || 0) + 1;
      return v;
    });

    return { text: out, hits: hits, contextual: contextual, touched: touched };
  }

  /**
   * 只检查、不修改：算出这个文件与映射表的匹配情况。
   * 用于上传后的覆盖率评估与预览。
   */
  function inspectText(text, restorer) {
    const s = String(text == null ? '' : text);
    const hitList = [];
    let hitEntries = 0;

    for (let i = 0; i < restorer.unique.length; i++) {
      const u = restorer.unique[i];
      if (s.indexOf(u.masked) >= 0) {
        hitEntries += 1;
        hitList.push({ masked: u.masked, original: u.original, count: countOf(s, u.masked) });
      }
    }

    const ambInText = [];
    for (let i = 0; i < restorer.ambiguous.length; i++) {
      const a = restorer.ambiguous[i];
      if (s.indexOf(a.masked) >= 0) {
        ambInText.push({
          masked: a.masked,
          candidates: a.candidates,
          count: countOf(s, a.masked),
          // 有上下文线索时就会真的被还原，预览里要跟「完全不还原」区分开
          resolvable: hasContext(s, a.masked),
        });
      }
    }

    const total = restorer.unique.length;
    return {
      total: total,
      hitEntries: hitEntries,
      coverage: total ? hitEntries / total : 0,
      hitList: hitList.sort(function (a, b) { return b.count - a.count; }),
      ambiguousInText: ambInText,
      ambiguousCount: ambInText.length,
    };
  }

  function countOf(hay, needle) {
    if (!needle) return 0;
    let n = 0;
    let i = hay.indexOf(needle);
    while (i >= 0) { n++; i = hay.indexOf(needle, i + needle.length); }
    return n;
  }

  /** 该片段在文本里是否至少有一处带上下文线索 */
  function hasContext(hay, needle) {
    let i = hay.indexOf(needle);
    while (i >= 0) {
      const before = hay.slice(Math.max(0, i - 16), i);
      if (CTX_ADDR.test(before) || CTX_PROV.test(before) || CTX_CITY.test(before)) return true;
      i = hay.indexOf(needle, i + needle.length);
    }
    return false;
  }

  // ------------------------------------------------------------------
  // 5. 表格还原
  // ------------------------------------------------------------------

  function restoreTableRows(rows, restorer) {
    let hits = 0;
    const cells = [];
    const out = rows.map(function (row, ri) {
      return row.map(function (cell, ci) {
        const r = restoreText(cell, restorer);
        if (r.hits) { hits += r.hits; cells.push({ row: ri, col: ci, hits: r.hits }); }
        return r.text;
      });
    });
    return { rows: out, hits: hits, cells: cells };
  }

  // ------------------------------------------------------------------
  // 6. 文本容器：BOM / 换行保持不变
  // ------------------------------------------------------------------

  function splitBOM(text) {
    if (text.charCodeAt(0) === 0xFEFF) return { bom: true, body: text.slice(1) };
    return { bom: false, body: text };
  }

  function restorePlain(text, restorer) {
    const wrapped = splitBOM(String(text == null ? '' : text));
    const r = restoreText(wrapped.body, restorer);
    return {
      text: (wrapped.bom ? '\uFEFF' : '') + r.text,
      hits: r.hits,
      touched: r.touched,
    };
  }

  /**
   * 还原一段 CSV/TSV 文本，保持分隔符与 BOM。
   */
  function restoreDelimited(text, restorer, delim) {
    const d = delim || ',';
    const wrapped = splitBOM(String(text == null ? '' : text));
    const rows = table.parseDelimited(wrapped.body, d);
    const res = restoreTableRows(rows, restorer);
    return {
      text: (wrapped.bom ? '\uFEFF' : '') + table.stringifyDelimited(res.rows, d),
      hits: res.hits,
      cells: res.cells,
    };
  }

  // ------------------------------------------------------------------
  // 7. 二进制容器还原（v4.0：还原的文件类型与脱敏侧同步）
  // ------------------------------------------------------------------
  /**
   * 把 restorer 适配成「假 mapper」，好复用 docx/xlsx 现有的排版遍历逻辑。
   *
   * 为什么这么做：docx/xlsx 的脱敏实现里，mapper 只被用到 `.get(类型, 原文)` 一个方法
   * （逐段落、逐单元格调用）。只要把 get() 换成「查表还原」，整条排版遍历、
   * 压缩包读写、XML 拼接逻辑都能原样复用，不必重写一套还原器——
   * 重写风险高（排版、转义、run 拆分等细节极易出错），复用是唯一稳妥路径。
   *
   * 注意：
   *   - get() 签名必须容错：调用方可能传 2 个或 3 个参数，多余参数忽略即可；
   *   - 返回原文（未命中）时绝不能返回 undefined，否则会把文件内容写坏成 "undefined"。
   */
  function makeRestoreMapper(restorer) {
    const stat = { hits: 0, contextual: 0 };
    return {
      stat: stat,
      get: function (_type, original) {
        if (original == null) return original;
        const r = restoreText(String(original), restorer);
        stat.hits += r.hits;
        stat.contextual += r.contextual || 0;
        return r.text;
      },
      // docx/xlsx 内部可能顺手读取这些状态，给安全默认值避免 undefined 崩
      skipValues: new Set(),
      overrideValues: new Map(),
      overrideTargets: new Map(),
      records: new Map(),
      isSkipped: function () { return false; },
      getOverride: function () { return null; },
      hasOverride: function () { return false; },
      overrideSourceOf: function () { return null; },
      setFile: function () {},
      setGeo: function () { return this; },
      // text.js 末尾会调 mapper.maskGeo(s) 处理省份/地市，假 mapper 必须提供，
      // 否则还原 docx/xlsx 时抛 "mapper.maskGeo is not a function" 直接失败。
      maskGeo: function (s) { return s; },
      bumpSecret: function () {},
      record: function () {},
      recordMasked: function () {},
      totalHits: function () { return 0; },
      classifiedHit: false,
    };
  }

  /**
   * 判断某扩展名能否还原（v4.0）。
   * 与脱敏侧对齐：text/docx/xlsx/doc/rtf/html 可还原；
   * **PDF 不可还原**——文字版走的是黑框遮盖/原位掩码，原文根本没保留在文件里，
   * 映射表能查到那条记录，但文件里没有可替换的锚点，属于能力边界而非缺陷。
   */
  const RESTORABLE_EXT = {
    // 纯文本家族（含伪装成 .doc 的 HTML/RTF，由 sniff 分流）
    text: ['txt', 'md', 'markdown', 'json', 'log', 'html', 'htm', 'xml', 'sql', 'yml', 'yaml',
      'ini', 'conf', 'cfg', 'properties', 'csv', 'tsv', 'js', 'ts', 'py', 'java', 'sh', 'bat', 'ps1'],
    word: ['docx', 'doc', 'wps', 'wpt', 'rtf'],
    sheet: ['xlsx'],
    // v4.0.x：压缩包。解包后对每个成员按上面三类还原，保持目录结构重新打包。
    archive: ['zip'],
  };

  // 压缩包还原的安全上限（防 zip 炸弹 / 误拖整个硬盘）
  const ZIP_LIMITS = {
    members: 2000,          // 最多成员数
    totalBytes: 200 * 1024 * 1024,   // 解压后总量 200MB
    memberBytes: 50 * 1024 * 1024,   // 单文件 50MB
    depth: 3,               // 嵌套 zip 最多 3 层
  };

  /** 压缩包成员路径安全检查：拒绝路径穿越与绝对路径 */
  function safeZipPath(name) {
    const s = String(name || '');
    if (!s || s.length > 1024) return false;
    if (s.charCodeAt(0) === 47 || s.charCodeAt(0) === 92) return false;         // / 开头
    if (/^[A-Za-z]:[\\/]/.test(s)) return false;                                 // C:\ 开头
    const parts = s.split(/[\\/]/);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '..') return false;                                       // 上跳
    }
    return true;
  }

  /**
   * 压缩包还原（v4.0.x）。
   * 解包 → 对每个成员调 restoreMember → 保持原目录结构重新打包。
   * 嵌套 zip 递归展开（最多 depth 层）；restoreMember 返回 null 表示该成员原样带过。
   *
   * @param {Uint8Array} buf
   * @param {(name:string, data:Uint8Array, depth:number) => Promise<{bytes:Uint8Array, hits:number, outName?:string}|null>} restoreMember
   * @param {number} depth 嵌套层数（根传 0）
   * @returns {Promise<{bytes:Uint8Array, hits:number, members:number, skipped:number}>}
   */
  async function restoreZip(buf, restoreMember, depth) {
    depth = depth || 0;
    if (depth >= ZIP_LIMITS.depth) throw new Error('压缩包嵌套超过 ' + ZIP_LIMITS.depth + ' 层，已停止展开');
    let files;
    try { files = await zip.unzip(buf); }
    catch (e) { throw new Error('不是有效的 zip：' + (e && e.message ? e.message : e)); }

    const names = Array.from(files.keys());
    if (names.length > ZIP_LIMITS.members) throw new Error('压缩包成员 ' + names.length + ' 个，超过上限 ' + ZIP_LIMITS.members);
    let total = 0;
    const entries = [];
    let hits = 0, skipped = 0;

    for (const name of names) {
      if (!safeZipPath(name)) { skipped++; continue; }                     // 路径穿越：丢弃并计数
      if (!name || /[\\/]$/.test(name)) { entries.push({ name: name, data: new Uint8Array(0) }); continue; } // 目录项
      const data = files.get(name);
      total += data.byteLength;
      if (data.byteLength > ZIP_LIMITS.memberBytes) throw new Error('成员「' + name + '」' + Math.round(data.byteLength / 1048576) + 'MB，超过单文件上限');
      if (total > ZIP_LIMITS.totalBytes) throw new Error('解压后总量超过 ' + Math.round(ZIP_LIMITS.totalBytes / 1048576) + 'MB');

      const r = await restoreMember(name, data, depth);
      if (r) {
        hits += r.hits || 0;
        entries.push({ name: r.outName || name, data: r.bytes });
      } else {
        skipped++;
        entries.push({ name: name, data: data });
      }
    }
    const bytes = await zip.createZip(entries);
    return { bytes: bytes, hits: hits, members: entries.length, skipped: skipped };
  }

  /** 该扩展名是否支持还原 */
  function canRestore(ext) {
    const e = String(ext || '').toLowerCase().replace(/^\./, '');
    for (const k in RESTORABLE_EXT) {
      if (RESTORABLE_EXT[k].indexOf(e) >= 0) return true;
    }
    return false;
  }

  /** PDF 等明确不可还原的格式：给出人话原因，界面据此提示 */
  function unreachableReason(ext) {
    const e = String(ext || '').toLowerCase().replace(/^\./, '');
    if (e === 'pdf') {
      return 'PDF 不支持还原：文字版 PDF 采用黑框遮盖或原位掩码，原文已从文件里彻底删除，' +
        '没有可替换回去的锚点。如需保留可还原能力，请在脱敏时选择 Word/Excel/文本格式。';
    }
    return '该格式不支持还原。';
  }

  return {
    parseMappingCSV: parseMappingCSV,
    classify: classify,
    buildRestorer: buildRestorer,
    restoreText: restoreText,
    inspectText: inspectText,
    restoreTableRows: restoreTableRows,
    restorePlain: restorePlain,
    restoreDelimited: restoreDelimited,
    makeRestoreMapper: makeRestoreMapper,
    canRestore: canRestore,
    unreachableReason: unreachableReason,
    ZIP_LIMITS: ZIP_LIMITS,
    safeZipPath: safeZipPath,
    restoreZip: restoreZip,
    RESTORABLE_EXT: RESTORABLE_EXT,
    escapeRegExp: escapeRegExp,
    countOf: countOf,
  };
});
