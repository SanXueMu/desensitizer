/**
 * table.js —— CSV / TSV 解析、表头定位与整格脱敏
 *
 * 相比 v1.0 的三点改进：
 *   1. 表头不再假定在第 1 行：前 10 行里找"最像表头"的一行（前缀说明行、标题行很常见）；
 *   2. 表头之前的内容（标题、说明）也走通用正则，不会漏；
 *   3. 兼容 Excel 导出的 "13812345678.0" 这类数值化文本。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? { rules: require('./rules.js'), text: require('./text.js') }
      : { rules: (root.DZ = root.DZ || {}), text: root.DZ }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const rules = deps.rules;
  const textMod = deps.text;
  const inferType = rules.inferType;
  const isHeaderLike = rules.isHeaderLike;
  const ACCT_HEADER_KW = rules.ACCT_HEADER_KW;
  const hasDataCell = rules.hasDataCell;
  const COL_BLOCK_KW = rules.COL_BLOCK_KW;
  const ALIAS2PROV = rules.ALIAS2PROV;
  const CITY_NAMES = rules.CITY_NAMES;
  const SURNAMES = rules.SURNAMES;
  const NAME_STOP = rules.NAME_STOP;
  const processText = textMod.processText;

  const BOM = '\uFEFF';
  const GENERIC = '通用规则';   // 列级"按内容自动识别"的占位规则名

  // ---------------------------------------------------------------- 解析 / 序列化

  /** RFC4180 解析（支持引号包裹、字段内换行与转义引号） */
  function parseDelimited(text, delim) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const rows = [];
    let row = [];
    let field = '';
    let inQuote = false;
    const n = text.length;
    for (let i = 0; i < n; i++) {
      const c = text.charAt(i);
      if (inQuote) {
        if (c === '"') {
          if (text.charAt(i + 1) === '"') { field += '"'; i++; }
          else inQuote = false;
        } else field += c;
        continue;
      }
      if (c === '"') { inQuote = true; continue; }
      if (c === delim) { row.push(field); field = ''; continue; }
      if (c === '\r') {
        if (text.charAt(i + 1) === '\n') continue;
        row.push(field); rows.push(row); row = []; field = '';
        continue;
      }
      if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
      field += c;
    }
    row.push(field);
    rows.push(row);
    while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
    return rows;
  }

  function stringifyDelimited(rows, delim) {
    return rows.map(function (r) {
      return r.map(function (c) {
        const s = String(c == null ? '' : c);
        return s.indexOf(delim) >= 0 || /["\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(delim);
    }).join('\r\n') + '\r\n';
  }

  // ---------------------------------------------------------------- 表头定位

  /**
   * 在前 10 行里找表头行。
   * 命中 ≥2 个可识别列 → 就是它；只命中 1 个且该行 80% 以上像表头 → 备选。
   * @returns {{index:number, map:Object<number,string>, bio:Array<number>}}
   */
  function locateHeader(rows) {
    const limit = Math.min(rows.length, 10);
    let weak = null;
    for (let r = 0; r < limit; r++) {
      const row = rows[r] || [];
      const nonEmpty = row.filter(function (v) { return v != null && String(v).trim() !== ''; });
      if (!nonEmpty.length) continue;
      // 有完整手机号/身份证/卡号/邮箱/IP/日期的行必然是数据行，不能当表头
      if (hasDataCell(row)) continue;

      const map = Object.create(null);
      const bio = [];
      let hits = 0;
      let acct = 0;   // v3.5：会计科目表头特征词（无敏感类型，但能定位表头行）
      for (let i = 0; i < row.length; i++) {
        const h = String(row[i] == null ? '' : row[i]);
        if (!h) continue;
        if (COL_BLOCK_KW.some(function (k) { return h.indexOf(k) >= 0; })) { bio.push(i); continue; }
        if (ACCT_HEADER_KW.some(function (k) { return h.indexOf(k) >= 0; })) acct += 1;
        const t = isHeaderLike(h) ? inferType(h) : null;
        if (t) { map[i] = t; hits += 1; }
      }
      if (hits >= 2 || acct >= 2) return { index: r, map: map, bio: bio };
      if (hits === 1 && !weak) {
        const like = nonEmpty.filter(function (v) { return isHeaderLike(String(v)); }).length;
        if (like / nonEmpty.length >= 0.8) weak = { index: r, map: map, bio: bio };
      }
    }
    return weak || { index: -1, map: Object.create(null), bio: [] };
  }

  // ---------------------------------------------------------------- 整格脱敏

  const RE_NAME_CELL = /^([\u4e00-\u9fa5]{2,4})(\d{0,3})$/;

  /** 姓名格可能是"张三/李四""张三、李四"这种多值，逐段判断 */
  function maskNameMulti(v, mapper) {
    let hit = false;
    const parts = v.split(/([/\n、，,])/);
    const out = parts.map(function (p) {
      if (RE_NAME_CELL.test(p) && SURNAMES.has(p.charAt(0)) && !NAME_STOP.has(p)) {
        hit = true;
        return mapper.get('姓名', p);
      }
      return p;
    });
    return hit ? out.join('') : null;
  }

  /** Excel 导出常把手机号存成 13812345678.0，这里剥掉尾巴 */
  function stripNumericTail(v) {
    return v.replace(/^(\d+)\.0+$/, '$1');
  }

  /**
   * 整格脱敏：先按列类型严格校验，校验不过就退回通用正则。
   * @param {string|null} typeName
   * @param {string} value
   * @param {object} mapper
   */
  function maskCell(typeName, value, mapper) {
    const raw = String(value == null ? '' : value);
    const v = stripNumericTail(raw.trim());
    if (v.charAt(0) === '=') return raw;

    if (typeName === '身份证号' && /^(?:\d{17}[\dXx]|\d{15})$/.test(v)) return mapper.get('身份证号', v);
    if (typeName === '手机号' && /^1[3-9]\d{9}$/.test(v)) return mapper.get('手机号', v);
    if (typeName === '银行卡号' && /^\d{15,19}$/.test(v)) return mapper.get('银行卡号', v);
    if (typeName === '护照号' && /^[EGD]\d{8}$/.test(v)) return mapper.get('护照号', v);

    if (typeName === '姓名') {
      const nm = RE_NAME_CELL.exec(v);
      if (nm) return mapper.get('姓名', nm[1]) + nm[2];
      const multi = maskNameMulti(v, mapper);
      if (multi !== null) return multi;
    }

    if (typeName === '地址' && v.length >= 6) return mapper.get('地址', v);
    if (typeName === '电子邮箱' && v.indexOf('@') >= 0) return mapper.get('电子邮箱', v);
    if (typeName === '车牌号' &&
      /^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-HJ-NP-Z][A-HJ-NP-Z0-9]{4,6}$/.test(v)) {
      return mapper.get('车牌号', v);
    }

    if (typeName === '客户名称') {
      // v4.0 修复：用户把「东溪嘉顺汽车零部件有限公司」改成「东溪嘉顺汽车零部件」后，
      // 整格分支直接 mapper.get(整段) 会**整格换成假名**，用户指定的那一段以外
      // （剩下的「有限公司」）没能保留。必须先看有没有改写。
      const ov = mapper && mapper.getOverride ? mapper.getOverride('客户名称', v) : null;
      if (ov && ov !== v) {
        const at = v.indexOf(ov);
        if (at >= 0) {
          return v.slice(0, at) + mapper.get('客户名称', ov) + v.slice(at + ov.length);
        }
        // 改写目标不在本格里（可能是另一个实体），退回通用正则
        return processText(raw, mapper);
      }
      // 整格就是一个机构名才假名化；带句读的（多机构混写）交给通用正则
      if (v.length >= 2 && v.length <= 60 && !/[，。；\n]/.test(v)) {
        return mapper.get('客户名称', v);
      }
      return processText(raw, mapper);
    }

    if (typeName === '省份') {
      const full = ALIAS2PROV.get(v);
      if (full) return mapper.get('省份', full);
    }

    if (typeName === '地市') {
      const core = v.endsWith('市') ? v.slice(0, -1) : v;
      if (CITY_NAMES.has(core)) return mapper.get('地市', core + '市');
    }

    return processText(raw, mapper);
  }

  // ---------------------------------------------------------------- 表格主流程

  /**
   * @param {string[][]} rows
   * @param {object} mapper
   * @returns {{rows:string[][], typedCount:number, bioCount:number, hasHeader:boolean,
   *            headerRow:number, notes:string[]}}
   */
  /**
   * @param {string[][]} rows
   * @param {object} mapper
   * @param {{headerRow:number, columnRules:Object}} [plan]
   *        字段配置计划。给了 plan 就只处理"用户确认过的列"：
   *          columnRules[i] = 类型名 → 整格按该类型脱敏
   *          columnRules[i] = '通用规则' → 按内容跑全类型正则
   *          columnRules[i] = null / 不存在 → 原样保留
   *        不给 plan 时退回 v2.1 的自动识别行为。
   * @returns {{rows:string[][], typedCount:number, bioCount:number, hasHeader:boolean,
   *            headerRow:number, notes:string[]}}
   */
  function processTableRows(rows, mapper, plan) {
    const notes = [];
    if (!rows.length) {
      return { rows: rows, typedCount: 0, bioCount: 0, hasHeader: false, headerRow: -1, notes: notes };
    }

    const auto = !plan || !plan.columnRules;

    let headerRow;
    let rules;              // 列索引 → 类型名 / GENERIC / null
    let bioCols = [];
    let hasHeader;

    if (auto) {
      const hdr = locateHeader(rows);
      headerRow = hdr.index;
      rules = Object.create(null);
      const bioSet = new Set(hdr.bio);
      hdr.bio.forEach(function (b) { rules[b.col] = '影像/生物识别'; });
      bioCols = hdr.bio.map(function (b) { return b.col; });
      for (const c in hdr.map) rules[c] = hdr.map[c];
      hasHeader = hdr.index >= 0;
      if (!hasHeader) notes.push('未识别到表头，已按纯文本逐格脱敏');
      else if (hdr.index > 0) notes.push('表头位于第 ' + (hdr.index + 1) + ' 行');
      if (bioCols.length) notes.push('移除影像/生物识别列 ' + bioCols.length + ' 列');
    } else {
      headerRow = plan.headerRow == null ? -1 : plan.headerRow;
      rules = plan.columnRules;
      hasHeader = headerRow >= 0;
    }

    // 配置模式下，表头之前的标题/说明行也只按"用户勾选过的类型"处理，
    // 不因为一句标题里恰好有个手机号就偷偷改掉（否则"不脱敏"承诺不成立）。
    let planTypes = null;
    if (!auto) {
      planTypes = new Set();
      for (const k in rules) {
        const v = rules[k];
        if (v && v !== GENERIC && v !== '影像/生物识别') planTypes.add(v);
      }
    }

    const typedCount = Object.keys(rules).filter(function (k) {
      const v = rules[k];
      return v && v !== GENERIC;
    }).length;
    const bioCount = Object.keys(rules).filter(function (k) { return rules[k] === '影像/生物识别'; }).length;

    const out = [];
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r].slice();

      if (r === headerRow) { out.push(row); continue; }        // 表头原样保留
      if (!row.some(function (v) { return v != null && String(v).trim() !== ''; })) {
        out.push(row);
        continue;
      }

      if (r < headerRow) {                                     // 表头之前的标题/说明行
        // v3.5：用户没勾任何类型时，标题行走通用文本规则（与自动模式一致）。
        // 标题/说明行是自由文本，不出现在"确认字段"清单里，用户从未对它做过
        // "不脱敏"确认；"编制单位：XX公司"这类单位名不该因为整表没勾列字段而漏脱。
        for (let i = 0; i < row.length; i++) {
          if (row[i] && String(row[i]).trim()) {
            row[i] = (planTypes && planTypes.size) ? processText(row[i], mapper, { types: planTypes })
              : processText(row[i], mapper);
          }
        }
        out.push(row);
        continue;
      }

      for (let i = 0; i < row.length; i++) {
        const cell = row[i];
        if (cell == null || String(cell).trim() === '') continue;
        const rule = Array.isArray(rules[i]) ? GENERIC : rules[i];

        if (rule === undefined || rule === null) {
          if (auto) row[i] = processText(cell, mapper);         // 自动模式：未识别列按通用正则兜底
          continue;                                             // 配置模式：用户没勾选，原样保留
        }
        if (rule === GENERIC) {
          row[i] = processText(cell, mapper);
        } else if (rule === '影像/生物识别') {
          row[i] = mapper.get('影像/生物识别', '列：' + String((rows[headerRow] || [])[i] || ''));
        } else {
          row[i] = maskCell(rule, cell, mapper);
        }
      }
      out.push(row);
    }

    return {
      rows: out,
      typedCount: typedCount,
      bioCount: bioCount,
      hasHeader: hasHeader,
      headerRow: headerRow,
      notes: notes,
    };
  }

  return {
    parseDelimited: parseDelimited,
    stringifyDelimited: stringifyDelimited,
    locateHeader: locateHeader,
    maskCell: maskCell,
    processTableRows: processTableRows,
    BOM: BOM,
  };
});
