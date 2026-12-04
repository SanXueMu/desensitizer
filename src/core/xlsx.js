/**
 * xlsx.js —— 零依赖 xlsx / xlsm 读写
 *
 * 思路：xlsx 本质是 zip + 一堆 XML。这里只做两件事：
 *   1. 解包后扫描工作表里的 <c> 单元格，取值（共享字符串 / 内联字符串 / 公式缓存值 / 数值）；
 *   2. 只改写"命中且发生变化"的单元格，改成 t="inlineStr" 的内联字符串，
 *      行、列、样式索引、其余节点全部原样保留，最后重新打包。
 *
 * 相比 v1.0 的改进：
 *   • 表头不再假定第 1 行：与前 10 行里最像表头的一行比对；
 *   • 数值型单元格（手机号/身份证常被存成数字）也能脱敏，改写为文本；
 *   • 单元格扫描改为单次正则，长表不再 O(n²)；
 *   • 工作表内若出现法定密级标识（国家秘密），整份文件硬阻断（抛 BLOCKED，无强制通道）。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? {
        zip: require('./zip.js'), rules: require('./rules.js'),
        text: require('./text.js'), table: require('./table.js'),
      }
      : { zip: (root.DZ = root.DZ || {}), rules: root.DZ, text: root.DZ, table: root.DZ }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const unzip = deps.zip.unzip;
  const createZip = deps.zip.createZip;
  const rules = deps.rules;
  const processText = deps.text.processText;
  const maskCell = deps.table.maskCell;

  const inferType = rules.inferType;
  const isHeaderLike = rules.isHeaderLike;
  const ACCT_HEADER_KW = rules.ACCT_HEADER_KW;
  const hasDataCell = rules.hasDataCell;
  const COL_BLOCK_KW = rules.COL_BLOCK_KW;
  const NOG = rules.NOG;

  const XML_DEC = new TextDecoder('utf-8');
  const XML_ENC = new TextEncoder();

  // ------------------------------------------------------------ XML 工具
  function unescapeXml(s) {
    if (s.indexOf('&') < 0) return s;
    return s.replace(/&(#x?[0-9a-fA-F]+|lt|gt|amp|quot|apos);/g, function (m, g) {
      switch (g) {
        case 'lt': return '<';
        case 'gt': return '>';
        case 'amp': return '&';
        case 'quot': return '"';
        case 'apos': return "'";
        default:
          if (g.charAt(1) === 'x' || g.charAt(1) === 'X') return String.fromCodePoint(parseInt(g.slice(2), 16));
          return String.fromCodePoint(parseInt(g.slice(1), 10));
      }
    });
  }

  function escapeXml(s) {
    return String(s)
      .replace(/[&<>]/g, function (c) { return c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'; })
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  }

  function getAttr(attrs, name) {
    const m = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*"([^"]*)"').exec(attrs);
    return m ? m[1] : null;
  }

  /** 取 <t> 富文本各 run 的文本拼接（跳过注音 rPh） */
  function runsText(xml) {
    const cleaned = xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '');
    let out = '';
    const re = /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g;
    let m;
    while ((m = re.exec(cleaned)) !== null) out += unescapeXml(m[1]);
    return out;
  }

  function parseSharedStrings(xml) {
    const out = [];
    const re = /<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g;
    let m;
    while ((m = re.exec(xml)) !== null) out.push(runsText(m[1]));
    return out;
  }

  // ------------------------------------------------------------ 单元格扫描

  // <c r="A1" t="s"><v>0</v></c>  或  <c r="A1" s="1"/>
  const RE_CELL = /<(?:\w+:)?c\b[^>]*\/>|<(?:\w+:)?c\b[^>]*>[\s\S]*?<\/(?:\w+:)?c>/g;
  const RE_TAG_OPEN = /^<(?:\w+:)?c\b([^>]*)>/;
  const RE_V = /<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/;

  function scanCells(xml) {
    const list = [];
    RE_CELL.lastIndex = 0;
    let m;
    while ((m = RE_CELL.exec(xml)) !== null) {
      const raw = m[0];
      if (raw.charCodeAt(raw.length - 2) === 47) continue;       // 自闭合空单元格
      const open = RE_TAG_OPEN.exec(raw);
      if (!open) continue;
      const innerStart = open[0].length;
      const innerEnd = raw.lastIndexOf('</');
      list.push({
        start: m.index,
        end: m.index + raw.length,
        attrs: open[1],
        inner: raw.slice(innerStart, innerEnd < innerStart ? innerStart : innerEnd),
      });
    }
    return list;
  }

  /**
   * 取单元格文本。
   * @returns {{text:string|null, numeric:boolean}} numeric=true 表示该格是数值且在 <v> 里
   */
  function cellValue(cell, shared) {
    const t = getAttr(cell.attrs, 't');
    if (t === 's') {
      const v = RE_V.exec(cell.inner);
      if (!v) return { text: null, numeric: false };
      const idx = parseInt(v[1], 10);
      const s = shared[idx];
      return { text: s === undefined ? null : s, numeric: false };
    }
    if (t === 'inlineStr') {
      const is = /<(?:\w+:)?is>([\s\S]*?)<\/(?:\w+:)?is>/.exec(cell.inner);
      return { text: is ? runsText(is[1]) : null, numeric: false };
    }
    if (t === 'str') {
      const v = RE_V.exec(cell.inner);
      return { text: v ? unescapeXml(v[1]) : null, numeric: false };
    }
    if (t === 'b' || t === 'e') return { text: null, numeric: false };
    // 无 t 属性 = 数值；也可能是公式单元格，<f> 之后带缓存值
    const v = RE_V.exec(cell.inner);
    if (!v) return { text: null, numeric: false };
    return { text: unescapeXml(v[1]), numeric: true };
  }

  function makeCell(attrs, text) {
    const r = getAttr(attrs, 'r');
    const s = getAttr(attrs, 's');
    let out = '<c';
    if (r) out += ' r="' + r + '"';
    if (s) out += ' s="' + s + '"';
    out += ' t="inlineStr"><is><t xml:space="preserve">' + escapeXml(text) + '</t></is></c>';
    return out;
  }

  function colIndex(ref) {
    const m = /^([A-Z]+)/.exec(ref || '');
    if (!m) return -1;
    let n = 0;
    const s = m[1];
    for (let i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
    return n;
  }

  function rowIndex(ref) {
    const m = /(\d+)$/.exec(ref || '');
    return m ? Number(m[1]) : -1;
  }

  // ------------------------------------------------------------ v4.0 位置描述

  /** 1 基列号 → 列字母（1→A, 27→AA） */
  function colName(n) {
    let s = '';
    let v = n;
    while (v > 0) {
      const r = (v - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      v = Math.floor((v - 1) / 26);
    }
    return s;
  }

  /** 单元格引用（行 1 基、列 1 基） */
  function refOf(row, col) {
    if (row < 0 || col < 1) return '';
    return colName(col) + row;
  }

  /** 展示用位置：工作表!单元格（工作表名为空时只显示单元格） */
  function cellLoc(sheetName, row, col) {
    const ref = refOf(row, col);
    if (!ref) return sheetName ? sheetName : '';
    return sheetName ? sheetName + '!' + ref : ref;
  }

  // ------------------------------------------------------------ 表头定位

  const NUMERIC_TYPES = new Set(['身份证号', '手机号', '银行卡号']);

  function locateHeaderRow(items) {
    // row -> col -> text
    const byRow = new Map();
    items.forEach(function (it) {
      if (it.row <= 0 || it.col < 0) return;
      let r = byRow.get(it.row);
      if (!r) { r = new Map(); byRow.set(it.row, r); }
      if (it.text != null && it.text !== '') r.set(it.col, it.text);
    });

    const rowNums = Array.from(byRow.keys()).sort(function (a, b) { return a - b; }).slice(0, 10);
    let weak = null;
    for (let k = 0; k < rowNums.length; k++) {
      const rn = rowNums[k];
      const cells = byRow.get(rn);
      if (hasDataCell(Array.from(cells.values()))) continue;
      const types = Object.create(null);
      const bio = [];
      let hits = 0;
      let acct = 0;   // v3.5：会计科目表头特征词（无敏感类型，但能定位表头行）
      cells.forEach(function (text, col) {
        if (COL_BLOCK_KW.some(function (kw) { return text.indexOf(kw) >= 0; })) {
          bio.push({ col: col, text: text });
          return;
        }
        if (ACCT_HEADER_KW.some(function (kw) { return text.indexOf(kw) >= 0; })) acct += 1;
        const t = isHeaderLike(text) ? inferType(text) : null;
        if (t) { types[col] = t; hits += 1; }
      });
      if (hits >= 2 || acct >= 2) return { row: rn, types: types, bio: bio };
      if (hits === 1 && !weak) {
        let like = 0;
        cells.forEach(function (text) { if (isHeaderLike(text)) like += 1; });
        if (cells.size && like / cells.size >= 0.8) weak = { row: rn, types: types, bio: bio };
      }
    }
    return weak || { row: 0, types: Object.create(null), bio: [] };
  }

  // ------------------------------------------------------------ 工作表处理

  function processSheetXml(xml, shared, mapper, opts) {
    opts = opts || {};
    // v4.0：位置信息用——把 sheet 名带进来，命中时记「工作表!单元格」
    const sheetName = opts.sheetName || '';
    const cells = scanCells(xml);
    const out0 = { xml: xml, changed: 0, typedCount: 0, bioCount: 0, hasHeader: false, classified: false };
    if (!cells.length) return out0;

    const items = [];
    for (const c of cells) {
      const ref = getAttr(c.attrs, 'r') || '';
      const v = cellValue(c, shared);
      items.push({ cell: c, row: rowIndex(ref), col: colIndex(ref), text: v.text, numeric: v.numeric });
    }

    // ---- 表头行与列规则：给了 plan 就用用户确认过的，否则自动识别 ----
    const plan = opts && opts.plan && opts.plan.columnRules ? opts.plan : null;
    const auto = !plan;
    let headerRow;
    let rules;
    const bioText = new Map();

    if (auto) {
      const hdr = locateHeaderRow(items);
      headerRow = hdr.row;
      rules = hdr.types;
      hdr.bio.forEach(function (b) {
        rules[b.col] = '影像/生物识别';
        bioText.set(b.col, b.text);
      });
    } else {
      // v3.5 行号语义对齐：profile 返回的 headerRow 是二维数组的 0 基下标
      // （locateHeader 的 index），而本函数的 it.row 是 1 基 XML 行号。
      // 不 +1 会导致：真表头行被当数据改写、表头上方一行（常是"编制单位：XX公司"
      // 标题行）被当表头跳过。无表头（-1）+1 得 0，行为与原先一致（全走数据分支）。
      headerRow = (plan.headerRow == null ? -1 : plan.headerRow) + 1;
      rules = plan.columnRules;
    }

    const GENERIC = '通用规则';
    // 配置模式下，表头之前的标题行也只按"用户勾选过的类型"处理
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
      return v && v !== GENERIC && v !== '影像/生物识别';
    }).length;
    const bioCount = Object.keys(rules).filter(function (k) { return rules[k] === '影像/生物识别'; }).length;

    const edits = [];
    let changed = 0;
    let classified = false;

    // v4.0：识别阶段与实际执行**必须走同一段代码**。
    // 以前识别是 profile 里另写的一套扫描，跟我们这里的判定（标题行怎么处理、
    // 哪些列跳过、maskCell 的规则）对不上，导致「识别到的值」和「实际被脱的值」
    // 不一致——用户据此修改自定义脱敏范围时就会指错位置。
    // 现在把本循环的逐格判定结果原样吐出来（opts.preview 为数组时收集），
    // 识别阶段直接消费这份预演结果，从根上保证两边一致。
    const preview = (opts && Array.isArray(opts.preview)) ? opts.preview : null;
    const recordPreview = preview ? function (ref, row, col, before, after, rule) {
      preview.push({
        ref: ref, row: row, col: col,
        before: before, after: after,
        rule: rule == null ? null : rule,
        changed: after !== before,
      });
    } : null;

    for (const it of items) {
      if (it.text == null || it.text === '') continue;

      if (!classified && NOG.classified.test(it.text)) classified = true;

      if (it.row > 0 && it.row < headerRow) {
        // 表头之前的标题/说明行
        if (!/[\u4e00-\u9fa5A-Za-z0-9@.]/.test(it.text)) continue;
        // v3.5：用户没勾任何类型时标题行走通用文本规则（同 table.js）：
        // 标题行是自由文本、不在"确认字段"清单里，"编制单位：XX公司"不该漏脱
        const loc = { label: cellLoc(sheetName, it.row, it.col), row: it.row, col: it.col, cell: refOf(it.row, it.col) };
        const masked = (planTypes && planTypes.size) ? processText(it.text, mapper, { types: planTypes, loc: loc })
          : processText(it.text, mapper, { loc: loc });
        if (recordPreview) recordPreview(refOf(it.row, it.col), it.row, it.col, it.text, masked, '标题行');
        if (masked !== it.text) {
          edits.push({ start: it.cell.start, end: it.cell.end, repl: makeCell(it.cell.attrs, masked) });
          changed += 1;
        }
        continue;
      }
      if (it.row === headerRow) continue;          // 表头本身不动

      // v3.5 修列号错位：计划的 columnRules 键来自 profile（colToIndex 0 基，A=0），
      // 而本函数的 colIndex 是 1 基（A=1）——plan 模式必须换算回 0 基再查，
      // 否则用户勾选的列规则会整体右移一列（勾 D 列实际脱 C 列，最后一列被漏掉）。
      // auto 模式的 rules 键由 locateHeaderRow 用同一 colIndex 生成，保持 1 基自洽。
      const ruleKey = plan ? it.col - 1 : it.col;
      const t = Array.isArray(rules[ruleKey]) ? '通用规则' : rules[ruleKey];
      const isBlank = t === undefined || t === null;

      if (isBlank && !auto) continue;              // 配置模式：用户没勾选这一列，原样保留

      const pvRef = refOf(it.row, it.col);
      let masked;
      if (t === '影像/生物识别') {
        masked = mapper.get('影像/生物识别', '列：' + (bioText.get(it.col) || ''));
        if (recordPreview) recordPreview(pvRef, it.row, it.col, it.text, masked, t);
      } else if (it.numeric) {
        // 数值单元格：只有"明确的敏感列"且值形如证件/手机/卡号时才改写，其余一律不动
        if (isBlank || t === GENERIC || !NUMERIC_TYPES.has(t)) {
          if (recordPreview) recordPreview(pvRef, it.row, it.col, it.text, it.text, null);
          continue;
        }
        const raw = it.text.replace(/\.0+$/, '');
        masked = maskCell(t, raw, mapper);
        if (recordPreview) recordPreview(pvRef, it.row, it.col, raw, masked, t);
        if (masked === raw) continue;
      } else {
        if (!/[\u4e00-\u9fa5A-Za-z0-9@.]/.test(it.text)) continue;
        const loc2 = { label: cellLoc(sheetName, it.row, it.col), row: it.row, col: it.col, cell: pvRef };
        masked = (isBlank || t === GENERIC) ? processText(it.text, mapper, { loc: loc2 }) : maskCell(t, it.text, mapper);
        if (recordPreview) recordPreview(pvRef, it.row, it.col, it.text, masked, isBlank ? null : t);
        if (masked === it.text) continue;
      }

      edits.push({ start: it.cell.start, end: it.cell.end, repl: makeCell(it.cell.attrs, masked) });
      changed += 1;
    }

    if (opts && opts.scanOnly) {
      return Object.assign(out0, {
        typedCount: typedCount,
        bioCount: bioCount,
        hasHeader: headerRow > 0,
        classified: classified,
      });
    }

    if (!edits.length) {
      return {
        xml: xml, changed: 0, typedCount: typedCount, bioCount: bioCount,
        hasHeader: headerRow > 0, classified: classified,
      };
    }

    let out = '';
    let last = 0;
    for (const e of edits) {
      out += xml.slice(last, e.start) + e.repl;
      last = e.end;
    }
    out += xml.slice(last);

    return {
      xml: out, changed: changed, typedCount: typedCount, bioCount: bioCount,
      hasHeader: headerRow > 0, classified: classified,
    };
  }

  function sheetPaths(files) {
    const names = [];
    files.forEach(function (_v, k) {
      if (/^xl\/worksheets\/[^/]+\.xml$/i.test(k)) names.push(k);
    });
    names.sort();
    return names;
  }

  /**
   * @param {ArrayBuffer|Uint8Array} input
   * @param {object} mapper
   * @param {(done:number, total:number, label:string)=>void} [onProgress]
   * @param {{sheetPlans?:object}} [opts]
   */
  async function processXlsx(input, mapper, onProgress, opts) {
    opts = opts || {};
    const files = await unzip(input);

    const shared = files.has('xl/sharedStrings.xml')
      ? parseSharedStrings(XML_DEC.decode(files.get('xl/sharedStrings.xml')))
      : [];

    const sheets = sheetPaths(files);
    if (!sheets.length) throw new Error('文件里未找到工作表，可能不是标准 xlsx');

    // 先把每张表解出来，顺带做国家秘密标识扫描，避免白干一场
    const decoded = [];
    let classified = false;
    for (const name of sheets) {
      const xml = XML_DEC.decode(files.get(name));
      decoded.push({ name: name, xml: xml });
      if (!classified && NOG.classified.test(xml.replace(/<[^>]*>/g, ''))) classified = true;
    }
    // v3.4：国家秘密硬阻断，无强制处理通道
    if (classified) {
      mapper.classifiedHit = true;
      mapper.record('国家秘密标识', '***（按策略不记录原文）');
      const err = new Error('工作表内命中法定密级标识（国家秘密）——禁止使用AI处理【国家秘密】内容，已阻断');
      err.code = 'BLOCKED';
      throw err;
    }

    const notes = [];
    const replaced = new Map();
    let totalCells = 0;
    let noHeader = 0;
    let bioTotal = 0;
    let typedTotal = 0;
    const sheetDetails = [];

    for (let i = 0; i < decoded.length; i++) {
      const d = decoded[i];
      const sheetPlan = opts.sheetPlans ? opts.sheetPlans[d.name] : null;
      const res = processSheetXml(d.xml, shared, mapper, {
        plan: sheetPlan,
        sheetName: d.name.replace(/^.*\//, '').replace(/\.xml$/i, ''),
      });
      totalCells += res.changed;
      sheetDetails.push({ name: d.name.replace(/^.*\//, ''), changed: res.changed });
      typedTotal += res.typedCount;
      bioTotal += res.bioCount;
      if (!res.hasHeader) noHeader += 1;
      if (res.changed) replaced.set(d.name, XML_ENC.encode(res.xml));
      if (onProgress) onProgress(i + 1, decoded.length, d.name.replace(/^.*\//, '').replace(/\.xml$/i, ''));
      await Promise.resolve();
    }

    if (noHeader) notes.push(noHeader + ' 个工作表未识别到表头，已按纯文本逐格脱敏');
    if (bioTotal) notes.push('影像/生物识别列 ' + bioTotal + ' 列已置为移除标记（内嵌图片需人工删除）');

    const entries = [];
    files.forEach(function (data, name) {
      entries.push({ name: name, data: replaced.has(name) ? replaced.get(name) : data });
    });
    const bytes = await createZip(entries);

    return {
      bytes: bytes, cells: totalCells, sheets: decoded.length,
      typedTotal: typedTotal, bioTotal: bioTotal, notes: notes,
      sheetDetails: sheetDetails,
    };
  }

  /**
   * v4.0：识别阶段的"预演"——用**执行阶段同一段代码**跑一遍，只收集每格会被脱成什么。
   *
   * 为什么要有它：识别原先在 profile.js 里另写了一套扫描，跟执行阶段的判定
   * （标题行怎么处理、哪些列跳过、maskCell 的规则）对不上。用户据此修改
   * 自定义脱敏范围时就会指错位置——这比"没扫到"更危险。
   * 现在两边共用 processSheetXml，识别看到的就是执行将做的。
   *
   * @param {object} sheetPlan {headerRow, columnRules, generic}
   * @returns {Array<{ref,row,col,before,after,rule,changed}>}
   */
  function previewSheet(xml, shared, mapper, sheetPlan, sheetName) {
    const preview = [];
    processSheetXml(xml, shared, mapper, {
      plan: sheetPlan,
      sheetName: sheetName,
      preview: preview,
    });
    return preview;
  }

  return {
    processXlsx: processXlsx,
    parseSharedStrings: parseSharedStrings,
    scanCells: scanCells,
    cellValue: cellValue,
    previewSheet: previewSheet,
  };
});
