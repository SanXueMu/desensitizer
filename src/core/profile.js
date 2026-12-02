/**
 * profile.js —— 字段识别（"上传后自动识别需要脱敏的字段"）
 *
 * 与 v2.1 的区别：v2.1 是"识别即脱敏"，这里是"先只看、不改"，输出一份字段清单
 * 交给界面让人确认、增删、换规则，确认后才执行。
 *
 * 三类文件统一成同一种结构：
 *   table / xlsx  → 一行一个"列字段"（列名 + 样例 + 建议规则 + 置信度 + 预估命中数）
 *   text          → 一行一个"信息类型"（类型 + 样例 + 命中数）
 *
 * 列类型的判断不只看表头，还看**这一列的值长什么样**：
 * 抽样扫描后统计各候选形态的占比，占比高的才算数；表头只作为加权证据。
 * 于是"字段1/列A/联系电话(2)"这类烂表头、以及表头写错的情况也能识别出来。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? {
        rules: require('./rules.js'), mapper: require('./mapper.js'), text: require('./text.js'),
        table: require('./table.js'), zip: require('./zip.js'),
      }
      : { rules: (root.DZ = root.DZ || {}), mapper: root.DZ, text: root.DZ, table: root.DZ, zip: root.DZ }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const rules = deps.rules;
  const Mapper = deps.mapper.Mapper;
  const processText = deps.text.processText;
  const parseDelimited = deps.table.parseDelimited;
  const locateHeader = deps.table.locateHeader;
  const unzip = deps.zip.unzip;

  const inferType = rules.inferType;
  const isHeaderLike = rules.isHeaderLike;
  const COL_BLOCK_KW = rules.COL_BLOCK_KW;
  const ALIAS2PROV = rules.ALIAS2PROV;
  const CITY_NAMES = rules.CITY_NAMES;
  const SURNAMES = rules.SURNAMES;
  const ORG_SUFFIX = rules.ORG_SUFFIX;
  const TYPE_META = rules.TYPE_META;
  const TYPE_RULE = rules.TYPE_RULE;
  const TYPE_LEVEL = rules.TYPE_LEVEL;
  const TYPE_CAT = rules.TYPE_CAT;
  const NOG = rules.NOG;

  /** 扫描行数上限：够判断形态，又不至于在大表上卡住 */
  const SCAN_ROWS = 3000;
  const SAMPLE_MAX = 3;

  const NO_MASK = '不脱敏';
  const GENERIC = '通用规则';

  /** 列级"处理方式"候选（顺序即下拉顺序） */
  const RULE_CHOICES = [
    { value: NO_MASK, group: '', label: '不脱敏（原样保留）' },
    { value: GENERIC, group: '', label: '通用规则（按内容自动识别）' },
    { value: '身份证号', group: '身份与联系' },
    { value: '护照号', group: '身份与联系' },
    { value: '手机号', group: '身份与联系' },
    { value: '电子邮箱', group: '身份与联系' },
    { value: '姓名', group: '身份与联系' },
    { value: '银行卡号', group: '金融' },
    { value: '车牌号', group: '行踪' },
    { value: 'IP地址', group: '行踪' },
    { value: '地址', group: '位置' },
    { value: '省份', group: '位置' },
    { value: '地市', group: '位置' },
    { value: '客户名称', group: '经营' },
    { value: '密钥/口令', group: '凭证' },
    { value: '影像/生物识别', group: '凭证' },
  ];

  /** 文本文件的"字段"= 信息类型，可选范围不含列级专用项 */
  const TEXT_TYPE_ORDER = TYPE_META
    .map(function (m) { return m[0]; })
    .filter(function (t) { return t !== '影像/生物识别'; });

  // ------------------------------------------------------------------ 单值形态判断

  const RE = {
    id: /^\d{17}[\dXx]$|^\d{15}$/,
    phone: /^1[3-9]\d{9}$/,
    passport: /^[EGD]\d{8}$/,
    bank: /^\d{15,19}$/,
    email: /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,4}\.[A-Za-z]{2,12}$/,
    plate: /^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-HJ-NP-Z][A-HJ-NP-Z0-9]{4,6}$/,
    ip: /^(?:(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)$/,
    cityName: /^[\u4e00-\u9fa5]{2,4}市$/,
    addr: /[\u4e00-\u9fa5]{2,}?(?:省|市|区|县|路|街|道|号|栋|幢|室|镇|村|巷|里)/,
    name: /^[\u4e00-\u9fa5]{2,4}$/,
    num: /^-?\d+(?:\.\d+)?$/,
    date: /^\d{4}[-/年]\d{1,2}([-/月]\d{1,2})?日?$|^\d{8}$/,
    secretKeyCol: /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|app[_-]?secret)/i,
  };

  function stripTail(v) {
    return v.replace(/^(\d+)\.0+$/, '$1');
  }

  /**
   * 判断"单个值"最像哪种敏感信息。
   * 顺序敏感：先长后短，先严格后宽松（18 位身份证必须先于 15-19 位银行卡）。
   */
  function valueTypeOf(raw) {
    const v = stripTail(String(raw == null ? '' : raw).trim());
    if (!v || v.length > 120) return null;

    if (RE.id.test(v)) return '身份证号';
    if (RE.phone.test(v)) return '手机号';
    if (RE.passport.test(v)) return '护照号';
    if (RE.plate.test(v)) return '车牌号';
    if (RE.ip.test(v)) return 'IP地址';
    if (RE.email.test(v)) return '电子邮箱';
    if (ALIAS2PROV.has(v)) return '省份';
    if (RE.cityName.test(v) && CITY_NAMES.has(v.slice(0, -1))) return '地市';
    if (RE.bank.test(v) && v.length >= 16) return '银行卡号';
    if (ORG_SUFFIX.some(function (s) { return v.endsWith(s); }) && v.length >= 4) return '客户名称';
    if (RE.addr.test(v) && v.length >= 8 && v.length <= 60) return '地址';
    if (RE.name.test(v) && SURNAMES.has(v.charAt(0))) return '姓名';
    return null;
  }

  /** 这个值算不算"有内容"（数字、日期单独归类，避免整列金额被当成敏感信息） */
  function isPlainValue(v) {
    return RE.num.test(v) || RE.date.test(v);
  }

  // ------------------------------------------------------------------ 样例脱敏
  let sampleMapper = null;
  function maskSample(type, value) {
    if (!sampleMapper) sampleMapper = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    return maskSampleWith(sampleMapper, type, value);
  }

  /** 用指定的 mapper 生成预览假名（值清单要按执行顺序分配，必须用独立实例） */
  function maskSampleWith(mm, type, value) {
    if (type === '影像/生物识别') return TYPE_RULE[type] ? '[已移除：生物识别/影像]' : '';
    if (type === '密钥/口令') return '***';
    return mm.get(type, String(value).trim());
  }

  function confidenceOf(ratio) {
    if (ratio >= 0.8) return 'high';
    if (ratio >= 0.5) return 'medium';
    return 'low';
  }

  // ------------------------------------------------------------------ 表格列识别

  /**
   * @param {string[][]} rows 整张表的二维数组
   * @returns {{headerRow:number, colCount:number, fields:Array}}
   */
  /** 0 基列号 → Excel 列字母（0→A、25→Z、26→AA） */
  function colLetter(n) {
    let s = '';
    let x = n + 1;
    while (x > 0) {
      const m = (x - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      x = Math.floor((x - 1) / 26);
    }
    return s;
  }

  function profileTable(rows, sheetName) {
    // v4.0：位置要精确到「工作表!单元格」或「第 N 行」，表格必须知道自己在哪个 sheet。
    const sheetTag = sheetName ? String(sheetName) : '';
    const hdr = locateHeader(rows);
    const headerRow = hdr.index;
    const header = headerRow >= 0 ? rows[headerRow] : [];
    const bodyStart = headerRow >= 0 ? headerRow + 1 : 0;

    let colCount = header.length;
    for (let r = 0; r < rows.length; r++) colCount = Math.max(colCount, rows[r].length);

    const totalRows = Math.max(rows.length - bodyStart, 0);
    const scanEnd = Math.min(rows.length, bodyStart + SCAN_ROWS);

    const fields = [];

    for (let c = 0; c < colCount; c++) {
      const headerText = String(header[c] == null ? '' : header[c]).trim();
      const label = headerText || ('第 ' + (c + 1) + ' 列');

      // 1) 表头指路：机构/影像类关键词优先
      let headerType = null;
      if (COL_BLOCK_KW.some(function (k) { return headerText.indexOf(k) >= 0; })) headerType = '影像/生物识别';
      else if (RE.secretKeyCol.test(headerText)) headerType = '密钥/口令';
      else if (isHeaderLike(headerText)) headerType = inferType(headerText);

      // 2) 值形态统计
      const tally = Object.create(null);
      const samplesByType = Object.create(null);
      const valueMapByType = Object.create(null);
      let scanned = 0;
      let filled = 0;
      let plain = 0;
      let hits = 0;

      for (let r = bodyStart; r < scanEnd; r++) {
        const row = rows[r];
        if (!row) continue;
        const raw = row[c];
        if (raw == null || String(raw).trim() === '') continue;
        scanned += 1;
        filled += 1;
        const v = String(raw).trim();
        const t = valueTypeOf(v);
        if (t) {
          tally[t] = (tally[t] || 0) + 1;
          hits += 1;
          const arr = samplesByType[t] || (samplesByType[t] = []);
          if (arr.length < SAMPLE_MAX) arr.push(v);
          // v3.8 值级选择：列里每个不同的值都要记（含次数），供确认页逐项勾选
          // v4.0：每个值记次数 + 出现位置（行号，UI 显示「第 12 行」并支持逐处开关）
          const vmap = valueMapByType[t] || (valueMapByType[t] = new Map());
          let ve = vmap.get(v);
          if (!ve) { ve = { count: 0, hits: [] }; vmap.set(v, ve); }
          ve.count += 1;
          if (ve.hits.length < 200) {
            const rowNo = r + 1;
            // v4.0：表格类给单元格坐标（Sheet1!D12 / 数据表!C3），比「第 N 行」精确到列
            const ref = colLetter(c) + rowNo;
            ve.hits.push({
              label: sheetTag ? sheetTag + '!' + ref : ref,
              row: rowNo,
              col: c,
              cell: ref,
              sheet: sheetTag || undefined,
            });
          }
        } else if (isPlainValue(stripTail(v))) {
          plain += 1;
        }
      }

      let valueType = null;
      let valueRatio = 0;
      for (const k in tally) {
        const ratio = scanned ? tally[k] / scanned : 0;
        if (ratio > valueRatio) { valueRatio = ratio; valueType = k; }
      }
      void filled;
      void plain;

      // 3) 表头与值形态融合
      let type = null;
      let source = 'none';
      let confidence = 'low';

      // v3.5：表头明示"物名"（科目/材料/产品等）时，值形态的姓名弱启发式不作数。
      // 启发式是「2–4 字中文 + 首字是姓氏」，会计科目（应收账款、库存现金…）
      // 首字恰为姓氏就会整列误判成姓名，科目名称列被整列假名化。
      const weakNameOnly = valueType === '姓名' && !headerType;
      const objectNameHeader = weakNameOnly &&
        /(科目|材料|物料|商品|货品|产品|部件|零件|项目|费用|课程|资产|凭证|摘要|税目|客户单位|供应商单位)/.test(headerText);

      if (objectNameHeader) {
        type = null; source = 'none'; confidence = 'none';
      } else if (valueType && headerType && valueType === headerType) {
        type = valueType; source = 'both'; confidence = confidenceOf(valueRatio);
      } else if (valueType && valueRatio >= 0.5) {
        type = valueType; source = 'value';
        confidence = (headerType && headerType !== valueType) ? 'medium' : confidenceOf(valueRatio);
      } else if (headerType) {
        type = headerType; source = 'header';
        confidence = valueRatio >= 0.3 ? 'medium' : 'low';
      } else if (valueType) {
        // v3.5：无表头佐证、占比又不过半的"姓名"弱启发式不自动启用。
        // 启发式是「2–4 字中文 + 首字是姓氏」，无表头的科目名称列（应收账款、
        // 银行存款…首字恰为姓氏）会被整列误判；真实姓名列占比通常 ≥0.5，
        // 走上一分支（medium/high），不受影响。
        const weakNameNoHeader = valueType === '姓名' && !headerType && valueRatio < 0.5;
        type = weakNameNoHeader ? null : valueType;
        source = 'value'; confidence = 'low';
      }

      const sampleVals = (type && samplesByType[type]) ? samplesByType[type] : [];
      const samples = sampleVals.map(function (v) { return maskSample(type, v); });

      // v4.0 修复「预计命中 7 但只有 6 个值」+ 假名错位：
      // 原来用 hits × (总行数/已扫描行) 放大估算，表格稀疏时严重失真
      // （实测一列 6 个公司名、200 行空行 → 估成 202），
      // 导致 ① 数字和值清单对不上 ② 按虚数分配假名序号，D4 本该「单位A」却成「单位B」。
      // 现在：扫描完整表（SCAN_ROWS 足够覆盖常见报表）时直接用 hits 精确值；
      //       只有行数真的超过 SCAN_ROWS 才按比例外推，且下限不低于已见命中数。
      const whole = totalRows <= SCAN_ROWS;
      const est = whole ? hits
        : (scanned ? Math.max(hits, Math.round(hits * (totalRows / Math.max(scanned, 1)))) : 0);
      // 值清单里的实际命中总数（不放大），用来跟 hits 交叉校验
      const valueTotal = (function () {
        let n = 0;
        const vm = valueMapByType[type];
        if (vm) vm.forEach(function (ve) { n += ve.count; });
        return n;
      })();

      fields.push({
        key: String(c),
        kind: 'column',
        col: c,
        label: label,
        header: headerText,
        sample: samples[0] || '',
        samples: samples,
        // 值级清单：每列命中的具体值
        values: (function () {
          if (!type || !valueMapByType[type]) return [];
          const arr = [];
          valueMapByType[type].forEach(function (ve, v) {
            arr.push({ original: v, count: ve.count, hits: ve.hits });
          });
          // v4.0：顺序必须与执行一致（按首次出现位置），否则预览的假名会错位。
          // 例如标题行 A2 的「远拓精密制造股份有限公司」执行时最先被脱成单位A，
          // 若这里按次数/插入顺序排，用户会看到 D4 预览为单位A 而实际是单位B。
          arr.forEach(function (x) {
            const h = (x.hits || [])[0] || {};
            x._ord = (h.row == null ? 0 : h.row) * 1000 + (h.col == null ? 0 : h.col);
          });
          arr.sort(function (a, b) { return a._ord - b._ord; });
          arr.forEach(function (x) { delete x._ord; });
          // masked 预览留到所有值（含标题行归并）都齐了再统一生成，
          // 否则这里排好序、外层再排一次，假名就和预览对不上了。
          return arr;
        })(),
        type: type || NO_MASK,
        suggested: type || NO_MASK,
        enabled: !!type,
        // 精确值优先：值清单里数出来的就是真实命中数
        hits: type ? (valueTotal || Math.max(est, 0)) : 0,
        confidence: type ? confidence : 'none',
        source: source,
        ratio: Math.round(valueRatio * 100),
      });
    }

    // v4.0 修复「标题行里的公司名没进值清单，导致值数少 1、假名整体错位」：
    // 扫描主体从 bodyStart（表头之后）开始，但执行阶段**会处理表头之前的标题行**
    // （如 A2「编制单位：远拓精密制造股份有限公司」→ 执行时脱成「单位A」）。
    // 两边不对称 → 用户看到 6 个值、D4 却拿到「单位B」。
    //
    // 做法：把标题行当成"整行自由文本"跑一遍文本规则，命中归到**同类型的列**上
    // （标题在 A2，但「远拓精密制造股份有限公司」是客户名称 → 归到 D 列的客户名称值清单）。
    // 这样 D 列值清单变成 7 个，且第一个正是执行时先被处理的「单位A」，顺序对齐。
    if (headerRow > 0 && fields.length) {
      const byType = Object.create(null);
      fields.forEach(function (f) {
        if (f.type && f.type !== NO_MASK && f.type !== GENERIC && !byType[f.type]) byType[f.type] = f;
      });
      for (let r = 0; r < headerRow && r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        row.forEach(function (cell) {
          const line = String(cell == null ? '' : cell).trim();
          if (!line) return;
          const tmp = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
          processText(line, tmp);
          tmp.records.forEach(function (rec) {
            const f = byType[rec.type];
            if (!f) return;                       // 该类型没有对应列 → 不归入（避免污染）
            const cellRef = colLetter(rec_type_col(f)) + (r + 1);
            let v = (f.values || []).filter(function (x) { return x.original === rec.original; })[0];
            if (!v) {
              v = { original: rec.original, masked: rec.masked, count: 0, hits: [] };
              f.values.push(v);
            }
            if (v.count === 0) {
              v.count = rec.count;
              v.hits.push({
                label: (sheetTag ? sheetTag + '!' : '') + cellRef,
                row: r + 1, col: f.col, cell: cellRef,
                sheet: sheetTag || undefined, inTitle: true,
              });
              f.hits += rec.count;
            }
          });
        });
      }
    }

    // v4.0 关键：值顺序必须**和执行顺序一致**，预览假名也要按同一顺序生成。
    // 执行阶段按行从上到下处理（先标题行 A2，才是 D4/D5…），
    // 假名（单位A/单位B…）就是按这个顺序分配的。
    // 原来按次数降序排，次数都是 1 时顺序不定 → 用户看到「D4 是单位A」，
    // 实际执行却是「A2=单位A、D4=单位B」，整体错位一格。
    //
    // 注意：这段必须在标题行归并**之后**、且对**所有表**都执行（含没有标题行的 CSV），
    // 否则 masked 预览为空（ui-probe「值项带掩码预览」会失败）。
    fields.forEach(function (f) {
      if (!f.values || !f.values.length) return;
      f.values.forEach(function (v) {
        const h = (v.hits || [])[0] || {};
        v._ord = (h.row == null ? 0 : h.row) * 1000 + (h.col == null ? 0 : h.col);
      });
      f.values.sort(function (a, b) { return a._ord - b._ord; });
      f.values.forEach(function (v) { delete v._ord; });
      const pm = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      f.values.forEach(function (v) { v.masked = maskSampleWith(pm, f.type, v.original); });
    });

    return { headerRow: headerRow, colCount: colCount, fields: fields };
  }

  function rec_type_col(f) { return f.col; }

  // ------------------------------------------------------------------ 文本类型识别

  /**
   * 文本文件没有"列"，直接把检出的 15 类信息变成可选字段。
   * 用一个临时 Mapper 跑一遍拿统计，样例用脱敏后的值（不泄露原文）。
   */
  function profileText(text, opts) {
    const m = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    // v4.0：预扫描也要带位置，否则 hits 的 label 为空，
    // 确认页只能退化成「第 1 处」「第 2 处」——用户要的是「第 12 行」「第 3 页」「第 5 段」。
    //
    // opts.segments 给定时按「段」处理，每段带自己的位置标签：
    //   PDF  → [{ text: 第N页全文, label: '第 3 页' }, ...]
    //   Word → [{ text: 第N段全文, label: '第 5 段' }, ...]
    // 这样一段内出现多次也能各自定位（页内再按行细分）。
    if (opts && Array.isArray(opts.segments) && opts.segments.length) {
      opts.segments.forEach(function (seg) {
        const segText = String(seg && seg.text != null ? seg.text : '');
        if (!segText) return;
        const segLabel = (seg && seg.label) || '';
        const lines = segText.split('\n');
        if (lines.length <= 20000) {
          for (let i = 0; i < lines.length; i++) {
            const ln = lines[i];
            if (!ln) continue;
            // 有段标签（页/段）时**只用段标签**：执行阶段写进映射表的也是「第 3 页」「第 5 段」，
            // 两处必须一致，否则用户确认页看到的和报告里对不上。
            const label = segLabel || ('第 ' + (i + 1) + ' 行');
            processText(ln, m, { loc: { label: label } });
          }
        } else {
          processText(segText, m, { loc: { label: segLabel || undefined } });
        }
      });
    } else {
      // 没有分段信息（纯文本文件）：按行号定位
      const scanLines = String(text).split('\n');
      if (scanLines.length <= 20000) {
        for (let i = 0; i < scanLines.length; i++) {
          const ln = scanLines[i];
          if (!ln) continue;
          processText(ln, m, { loc: { label: '第 ' + (i + 1) + ' 行' } });
        }
      } else {
        processText(text, m);
      }
    }

    // 值级选择用：每个类型下命中的**具体值**清单。
    // 确认页要让用户逐值勾选（"这家公司不脱、那家公开无所谓"），
    // 所以必须保留原文 + 出现次数 + 掩码后的样子，不能只留几个已掩码的样本。
    const byType = new Map();
    m.records.forEach(function (rec) {
      let e = byType.get(rec.type);
      if (!e) { e = { hits: 0, samples: [], values: [] }; byType.set(rec.type, e); }
      e.hits += rec.count;
      if (rec.type !== '密钥/口令' && rec.type !== '国家秘密标识') {
        if (e.samples.length < SAMPLE_MAX && e.samples.indexOf(rec.masked) < 0) {
          e.samples.push(rec.masked);
        }
        // 完整值清单（对密钥类不收集原文，避免把口令明文带到界面/报告里）
        // 同一原文在多处出现时 records 已按 key 合并，这里直接推入即可
        // v4.0：同时带上每次命中的位置，UI 可展开看「出现在哪」并逐处开关
        e.values.push({
          original: rec.original,
          masked: rec.masked,
          count: rec.count,
          hits: (rec.hits || []).map(function (h) {
            return { label: h.label || '', file: h.file || '', page: h.page, off: !!h.off };
          }),
        });
      }
    });
    // 出现次数多的排前面，用户最先看到最要紧的
    byType.forEach(function (e) {
      e.values.sort(function (a, b) { return b.count - a.count; });
    });

    const fields = TEXT_TYPE_ORDER.map(function (t) {
      const e = byType.get(t);
      return {
        key: t,
        kind: 'type',
        col: -1,
        label: t,
        header: t,
        sample: e && e.samples[0] ? e.samples[0] : (e ? '***' : ''),
        samples: e ? e.samples : [],
        type: t,
        suggested: t,
        enabled: !!e,
        hits: e ? e.hits : 0,
        confidence: e ? 'high' : 'none',
        source: e ? 'scan' : 'none',
        ratio: e ? 100 : 0,
        level: TYPE_LEVEL[t] || '',
        cat: TYPE_CAT[t] || 0,
        // 值级清单：确认页展开后逐项勾选
        values: e ? e.values : [],
      };
    });

    const classified = !!byType.get('国家秘密标识');
    return { headerRow: -1, colCount: 0, fields: fields, classified: classified };
  }

  // ------------------------------------------------------------------ xlsx

  function unescapeXml(s) {
    return String(s).replace(/&(#x?[0-9a-fA-F]+|lt|gt|amp|quot|apos);/g, function (m, g) {
      switch (g) {
        case 'lt': return '<'; case 'gt': return '>'; case 'amp': return '&';
        case 'quot': return '"'; case 'apos': return "'";
        default:
          return (g.charAt(1) === 'x' || g.charAt(1) === 'X')
            ? String.fromCodePoint(parseInt(g.slice(2), 16))
            : String.fromCodePoint(parseInt(g.slice(1), 10));
      }
    });
  }

  /** 工作表显示名 → zip 内路径 */
  function sheetNameMap(files) {
    const map = new Map();
    const wb = files.get('xl/workbook.xml');
    const rels = files.get('xl/_rels/workbook.xml.rels');
    if (!wb || !rels) return map;

    const wbText = new TextDecoder('utf-8').decode(wb);
    const relText = new TextDecoder('utf-8').decode(rels);

    const relMap = new Map();
    const reRel = /<Relationship\b[^>]*>/g;
    let m;
    while ((m = reRel.exec(relText)) !== null) {
      const tag = m[0];
      const id = /Id="([^"]+)"/.exec(tag);
      const target = /Target="([^"]+)"/.exec(tag);
      if (id && target) {
        let t = target[1];
        t = t.replace(/^\/?xl\//, '').replace(/^\.\//, '');
        relMap.set(id[1], 'xl/' + t);
      }
    }

    const reSheet = /<(?:\w+:)?sheet\b[^>]*>/g;
    while ((m = reSheet.exec(wbText)) !== null) {
      const tag = m[0];
      const nm = /name="([^"]*)"/.exec(tag);
      const rid = /\br:id="([^"]+)"/.exec(tag);
      if (nm && rid && relMap.has(rid[1])) map.set(nm[1], relMap.get(rid[1]));
    }
    return map;
  }

  function colToIndex(ref) {
    const m = /^([A-Z]+)/.exec(ref || '');
    if (!m) return -1;
    let n = 0;
    for (let i = 0; i < m[1].length; i++) n = n * 26 + (m[1].charCodeAt(i) - 64);
    return n - 1;
  }

  /** 把一张工作表读成二维数组（稀疏补齐），交给 profileTable 复用同一套列识别 */
  function sheetToRows(xml, shared) {
    const RE_CELL = /<(?:\w+:)?c\b[^>]*\/>|<(?:\w+:)?c\b[^>]*>[\s\S]*?<\/(?:\w+:)?c>/g;
    const RE_TAG = /^<(?:\w+:)?c\b([^>]*)>/;
    const RE_V = /<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/;
    const RE_IS = /<(?:\w+:)?is>([\s\S]*?)<\/(?:\w+:)?is>/;
    const RE_T = /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g;

    function runsText(x) {
      const cleaned = x.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '');
      let out = '';
      let mm;
      RE_T.lastIndex = 0;
      while ((mm = RE_T.exec(cleaned)) !== null) out += unescapeXml(mm[1]);
      return out;
    }

    const cells = [];
    let maxRow = 0;
    let maxCol = 0;
    let classified = false;
    let m;
    RE_CELL.lastIndex = 0;
    while ((m = RE_CELL.exec(xml)) !== null) {
      const raw = m[0];
      if (raw.charCodeAt(raw.length - 2) === 47) continue;
      const open = RE_TAG.exec(raw);
      if (!open) continue;
      const attrs = open[1];
      const r = /r="([A-Z]+\d+)"/.exec(attrs);
      if (!r) continue;
      const row = parseInt(/(\d+)$/.exec(r[1])[1], 10);
      const col = colToIndex(r[1]);
      if (row <= 0 || col < 0) continue;

      const t = /t="([^"]*)"/.exec(attrs);
      const inner = raw.slice(open[0].length, raw.lastIndexOf('</'));
      let text = '';

      if (t && t[1] === 's') {
        const v = RE_V.exec(inner);
        if (v) {
          const idx = parseInt(v[1], 10);
          text = shared[idx] === undefined ? '' : shared[idx];
        }
      } else if (t && t[1] === 'inlineStr') {
        const is = RE_IS.exec(inner);
        text = is ? runsText(is[1]) : '';
      } else if (t && t[1] === 'str') {
        const v = RE_V.exec(inner);
        text = v ? unescapeXml(v[1]) : '';
      } else if (!t || t[1] === 'n') {
        const v = RE_V.exec(inner);
        text = v ? unescapeXml(v[1]) : '';
      }

      if (classified === false && NOG.classified.test(text)) classified = true;
      cells.push([row, col, text]);
      if (row > maxRow) maxRow = row;
      if (col > maxCol) maxCol = col;
    }

    const rows = [];
    for (let i = 0; i <= maxRow; i++) rows.push(new Array(maxCol + 1).fill(''));
    cells.forEach(function (c) { rows[c[0] - 1][c[1]] = c[2]; });
    rows.classified = classified;
    return rows;
  }

  function parseShared(xml) {
    const out = [];
    const re = /<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g;
    const reT = /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const cleaned = m[1].replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '');
      let s = '';
      let mm;
      reT.lastIndex = 0;
      while ((mm = reT.exec(cleaned)) !== null) s += unescapeXml(mm[1]);
      out.push(s);
    }
    return out;
  }

  /**
   * @returns {Promise<{sheets:Array<{key:string,name:string,headerRow:number,fields:Array}>}>}
   */
  async function profileXlsx(input) {
    const files = await unzip(input);
    const dec = new TextDecoder('utf-8');
    const shared = files.has('xl/sharedStrings.xml') ? parseShared(dec.decode(files.get('xl/sharedStrings.xml'))) : [];
    const nameMap = sheetNameMap(files);

    const paths = [];
    files.forEach(function (_v, k) {
      if (/^xl\/worksheets\/[^/]+\.xml$/i.test(k)) paths.push(k);
    });
    paths.sort();

    const rev = new Map();
    nameMap.forEach(function (path, name) { rev.set(path, name); });

    const sheets = [];
    let classified = false;
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      const name = rev.get(path) || ('工作表' + (i + 1));
      const rows = sheetToRows(dec.decode(files.get(path)), shared);
      if (rows.classified) classified = true;
      const p = profileTable(rows, name);
      sheets.push({
        // key 必须是 zip 内路径：执行阶段 processXlsx 按路径查计划
        key: path,
        path: path,
        name: name,
        headerRow: p.headerRow,
        colCount: p.colCount,
        fields: p.fields,
        rowCount: rows.length,
      });
    }
    return { sheets: sheets, classified: classified };
  }

  // ------------------------------------------------------------------ 计划编译

  /**
   * 把界面上编辑过的字段行编译成执行计划（表格 / 工作表）。
   * type 为 不脱敏 或未启用 → 该列原样输出。
   */
  function compileSheet(fields, headerRow) {
    const columnRules = Object.create(null);
    let generic = false;
    fields.forEach(function (f) {
      if (f.removed) return;
      if (!f.enabled || f.type === NO_MASK) { columnRules[f.col] = null; return; }
      if (f.type === GENERIC) { generic = true; columnRules[f.col] = GENERIC; return; }
      columnRules[f.col] = f.type;
    });
    return { headerRow: headerRow, columnRules: columnRules, generic: generic };
  }

  /** 文本：只跑勾选的类型 */
  function compileText(fields) {
    const types = [];
    const names = [];
    fields.forEach(function (f) {
      if (f.removed || !f.enabled) return;
      if (f.type && f.type !== NO_MASK && f.type !== GENERIC) types.push(f.type);
      // v3.6：版式层提示的"标题姓名"，只有用户勾选了姓名字段才带入计划
      if (f.type === '姓名' && f.names && f.names.length) names.push.apply(names, f.names);
    });
    return { types: types, names: names.length ? names : undefined };
  }

  /** 计划里是否用到某个类型（决定省市替换、通用兜底等全局开关） */
  function planUsesType(plan, type) {
    if (!plan) return true;
    if (Array.isArray(plan.types)) return plan.types.indexOf(type) >= 0;
    const sheets = plan.sheets ? Object.keys(plan.sheets).map(function (k) { return plan.sheets[k]; }) : [plan];
    for (const s of sheets) {
      if (!s || !s.columnRules) continue;
      for (const k in s.columnRules) if (s.columnRules[k] === type) return true;
      if (s.generic) return true;
    }
    return false;
  }

  return {
    NO_MASK: NO_MASK,
    GENERIC: GENERIC,
    RULE_CHOICES: RULE_CHOICES,
    TEXT_TYPE_ORDER: TEXT_TYPE_ORDER,
    valueTypeOf: valueTypeOf,
    profileTable: profileTable,
    profileText: profileText,
    profileXlsx: profileXlsx,
    compileSheet: compileSheet,
    compileText: compileText,
    planUsesType: planUsesType,
    SCAN_ROWS: SCAN_ROWS,
  };
});
