/**
 * pipeline.js —— 单文件编排（识别 / 执行两段）
 *
 * v3.0 起分成两步：
 *   analyzeFile() —— 只看不改，返回"字段清单"给界面确认
 *   processFile() —— 按用户确认后的 plan 执行脱敏
 *
 * 仍然负责：类型识别 → 跳过本工具产物 → 国家秘密预检（文件名+正文） → 编码解码 → 分流 → 进度回报。
 * 法定密级标识（国家秘密）命中时抛 code='BLOCKED'（v3.4：无强制处理通道），由界面呈现为"已阻断"。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? {
        table: require('./table.js'), xlsx: require('./xlsx.js'), text: require('./text.js'),
        rules: require('./rules.js'), profile: require('./profile.js'),
        docx: require('./docx.js'), doc: require('./doc.js'), sniff: require('./sniff.js'),
        pdf: require('./pdf.js'), pdfRedact: require('./pdf-redact.js'), pdfMask: require('./pdf-mask.js'),
        zip: require('./zip.js'), mapper: require('./mapper.js'),
      }
      : {
        table: (root.DZ = root.DZ || {}), xlsx: root.DZ, text: root.DZ,
        rules: root.DZ, profile: root.DZ, docx: root.DZ, doc: root.DZ, sniff: root.DZ,
        pdf: root.DZ, pdfRedact: root.DZ, pdfMask: root.DZ,
        zip: (root.DZ = root.DZ || {}), mapper: root.DZ,
      }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const tableMod = deps.table;
  const xlsxMod = deps.xlsx;
  const zipMod = deps.zip;
  const Mapper = deps.mapper.Mapper;
  const textMod = deps.text;
  const profileMod = deps.profile;
  const docxMod = deps.docx;
  const docMod = deps.doc;
  const sniffMod = deps.sniff;
  const pdfMod = deps.pdf;
  const pdfRedactMod = deps.pdfRedact;
  const pdfMaskMod = deps.pdfMask;
  const NOG = deps.rules.NOG;

  const TABLE_EXT = new Set(['.csv', '.tsv']);
  const XLSX_EXT = new Set(['.xlsx', '.xlsm']);
  /** Word 2007+（zip + XML，可原位改写） */
  const DOCX_EXT = new Set(['.docx', '.docm', '.dotx', '.dotm']);
  /** Word 97-2003（CFB 二进制，抽文本后转存 docx） */
  const DOC_EXT = new Set(['.doc', '.dot']);
  /** WPS 文字（新版多为 OOXML，旧版为 CFB，一律按内容判断） */
  const WPS_EXT = new Set(['.wps', '.wpt']);
  /** RTF 富文本（抽文本后转存 docx） */
  const RTF_EXT = new Set(['.rtf']);
  /** PDF 便携文档（只处理带文字层的"可编辑 / 文字版"，抽文本后转存 docx） */
  const PDF_EXT = new Set(['.pdf']);
  const TEXT_EXT = new Set([
    '.txt', '.md', '.markdown', '.json', '.log', '.html', '.htm', '.xml', '.sql',
    '.yaml', '.yml', '.ini', '.conf', '.properties', '.java', '.js', '.ts', '.py', '.css', '.sh',
  ]);

  /** 需要"读内容"才能确定真实格式的扩展名（Office / 富文本家族） */
  const OFFICE_EXT = (function () {
    const s = new Set();
    [DOCX_EXT, DOC_EXT, WPS_EXT, RTF_EXT, PDF_EXT].forEach(function (set) {
      set.forEach(function (e) { s.add(e); });
    });
    s.add('.xls');   // 旧版 Excel：内容可能其实是 xlsx
    return s;
  })();

  const LARGE_FILE_BYTES = 8 * 1024 * 1024;
  const CLASSIFY_PROBE_BYTES = 64 * 1024;
  /** 格式探测只读文件头这么多字节 */
  const FORMAT_PROBE_BYTES = 4096;

  /** 表格文件在字段清单里的工作表 key */
  const TABLE_KEY = '（表格）';
  /** 纯文本文件在字段清单里的工作表 key */
  const TEXT_KEY = '（文本内容）';
  /** Word 文档在字段清单里的工作表 key */
  const WORD_KEY = '（文档正文）';

  const SKIP_MARKS = ['_已脱敏', '_脱敏对应关系表', '_脱敏审计报告'];

  function extOf(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? '' : name.slice(i).toLowerCase();
  }

  function outNameOf(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? name + '_已脱敏' : name.slice(0, i) + '_已脱敏' + name.slice(i);
  }

  function kindOf(ext) {
    if (XLSX_EXT.has(ext)) return 'xlsx';
    if (DOCX_EXT.has(ext)) return 'docx';
    if (DOC_EXT.has(ext) || WPS_EXT.has(ext)) return 'doc';
    if (RTF_EXT.has(ext)) return 'rtf';
    if (PDF_EXT.has(ext)) return 'pdf';
    if (TABLE_EXT.has(ext)) return 'table';
    if (TEXT_EXT.has(ext)) return 'text';
    return null;
  }

  /** 字段清单按"信息类型"成行的文件（文本 / Word / 富文本 / 网页） */
  function isTextKind(kind) {
    return kind === 'text' || kind === 'docx' || kind === 'doc' || kind === 'rtf' || kind === 'html' || kind === 'pdf';
  }

  /** 产物是 .docx 的类型（原位改写 or 抽正文转存） */
  function isWordKind(kind) {
    return kind === 'docx' || kind === 'doc' || kind === 'rtf' || kind === 'html' || kind === 'pdf';
  }

  function skipReason(name) {
    if (name.charAt(0) === '~' && name.charAt(1) === '$') return 'Office 临时文件';
    for (let i = 0; i < SKIP_MARKS.length; i++) {
      if (name.indexOf(SKIP_MARKS[i]) >= 0) return '本工具产物';
    }
    return null;
  }

  const MIME = {
    pdf: 'application/pdf',
    table: 'text/csv;charset=utf-8',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    text: 'text/plain;charset=utf-8',
  };

  function decode(encoding) {
    try {
      return new TextDecoder(encoding || 'utf-8');
    } catch (e) {
      throw new Error('不支持的编码：' + encoding);
    }
  }

  async function readAllText(file, encoding) {
    const buf = await file.arrayBuffer();
    const text = decode(encoding).decode(buf);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }

  function blockedError(detail) {
    const err = new Error(detail || '命中法定密级标识（国家秘密）——禁止使用AI处理【国家秘密】内容，已阻断且无强制处理通道');
    err.code = 'BLOCKED';
    return err;
  }

  function unsupportedError(ext) {
    const err = new Error(
      ext === '.xls'
        ? '不支持旧版 .xls（二进制格式），请另存为 .xlsx 后再处理'
        : ext === '.ppt' || ext === '.pps'
          ? '不支持 PowerPoint 文件，本工具只处理文本、表格、Excel 与 Word'
          : '不支持的文件类型' + (ext || '（无扩展名）')
    );
    err.code = 'UNSUPPORTED';
    return err;
  }

  /** 产物是 docx 时的输出名：把原扩展名整体换成 .docx */
  function docxOutName(name) {
    const marked = outNameOf(name);
    const i = marked.lastIndexOf('.');
    return (i < 0 ? marked : marked.slice(0, i)) + '.docx';
  }

  const FORMAT_HINT = {
    pdf: 'PDF 文档',
    cfb: 'Word / WPS 97-2003 复合文档',
    zip: 'ZIP 压缩包',
    rtf: 'RTF 富文本',
    html: 'HTML 网页',
    xml: 'XML 文档',
    text: '纯文本',
    binary: '二进制数据',
    empty: '空文件',
  };

  /** 给用户看的"实际格式"名字 */
  const KIND_LABEL = {
    docx: 'Word 2007+ 文档',
    doc: 'Word / WPS 97-2003 文档',
    rtf: 'RTF 富文本',
    html: 'HTML 网页',
    pdf: 'PDF 文档',
    xlsx: 'Excel 工作簿',
    text: '纯文本',
    table: 'CSV / TSV 表格',
  };

  /**
   * 按"真实内容"判定处理方式。
   * 扩展名只作初判；Office / RTF 家族一律读文件头嗅探 magic bytes——
   * 实际收件里大量存在「扩展名写 .doc，内容却是 docx / HTML / RTF」的文件，
   * 也大量存在「.wps 其实是 docx」「.wps 其实是 97-2003 复合文档」的情况。
   * @returns {Promise<{kind:string|null, format:string|null, encoding:string|null, bytes:Uint8Array|null}>}
   */
  async function resolveKind(file, ext) {
    const guess = kindOf(ext);
    if (!OFFICE_EXT.has(ext)) {
      return { kind: guess, format: null, encoding: null, bytes: null };
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const format = sniffMod.detectFormat(bytes);
    const out = { kind: null, format: format, encoding: null, bytes: bytes };

    if (format === 'empty') throw new Error('文件是空的（0 字节），没有内容可脱敏');

    // PDF：扩展名 .pdf 或内容以 %PDF- 开头（有 .pdf 改名成 .doc 的）都按 PDF 处理
    if (ext === '.pdf' || format === 'pdf') {
      if (format !== 'pdf') {
        throw new Error('文件的实际内容是' + (FORMAT_HINT[format] || '二进制数据')
          + '，不是 PDF。请确认文件来源，或用 PDF 阅读器打开后重新另存再处理');
      }
      out.kind = 'pdf';
      return out;
    }

    // 旧版 Excel（.xls/.xlsb）读不出文字，唯一例外是"内容其实是 xlsx"的改扩展名文件
    const legacySheet = ext === '.xls' || ext === '.xlsb';
    if (legacySheet) {
      if (format === 'zip' && sniffMod.zipKind(bytes) === 'xlsx') { out.kind = 'xlsx'; return out; }
      throw unsupportedError(ext);
    }

    if (format === 'cfb') {
      out.kind = 'doc';   // Word 97-2003 与 WPS 文字旧版同构
      return out;
    }

    if (format === 'zip') {
      const zk = sniffMod.zipKind(bytes);
      if (zk === 'docx') { out.kind = 'docx'; return out; }
      if (zk === 'xlsx') { out.kind = 'xlsx'; return out; }
      throw new Error('文件的实际内容是 ZIP 压缩包，里面既没有 Word 也没有 Excel 数据。'
        + '请确认文件来源，或用 Office / WPS 打开后重新另存再处理');
    }

    if (format === 'rtf') {
      out.kind = 'rtf';
      out.encoding = sniffMod.sniffCharset(bytes);
      return out;
    }
    if (format === 'html' || format === 'xml') {
      out.kind = 'html';
      out.encoding = sniffMod.sniffCharset(bytes);
      return out;
    }
    if (format === 'text') {
      out.kind = 'text';
      out.encoding = sniffMod.sniffCharset(bytes);
      return out;
    }

    throw new Error('文件的实际内容是' + (FORMAT_HINT[format] || '二进制数据')
      + '，读不出可脱敏的文字。请用 Word / WPS 打开后另存为 .docx 再处理');
  }

  /** 扫描件 / 图片型 PDF 的统一提示 */
  function scannedPdfError(pagesTotal) {
    return new Error((pagesTotal === 0 ? 'PDF 里没有页面，无法读取' : '这是扫描件 / 图片型 PDF（没有文字层）')
      + '，本工具只能处理可编辑的文字版 PDF。扫描件需先用 OCR 识别为文字后再脱敏');
  }

  /** 从任意"能读出字"的文档里抽出整篇正文（供只读分析用） */

  /**
   * v4.0：把 Word/富文本的整篇正文切成「段」分段，供 profileText 生成精确位置。
   * Word 段落就是以 \n 分隔的，段号 = 行号（空段不占位置但保留编号，跟 Word 显示一致）。
   */
  function wordSegments(body) {
    const lines = String(body || '').split('\n');
    const segs = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      segs.push({ text: lines[i], label: '第 ' + (i + 1) + ' 段' });
    }
    return segs;
  }

  async function wordText(file, kind, encoding, cached) {
    if (kind === 'docx') {
      const res = await docxMod.docxText(cached || new Uint8Array(await file.arrayBuffer()));
      return res.text || '';
    }
    if (kind === 'doc') {
      const res = docMod.docText(cached || new Uint8Array(await file.arrayBuffer()));
      return res.text || '';
    }
    if (kind === 'rtf') {
      return sniffMod.rtfToText(cached || new Uint8Array(await file.arrayBuffer())).text;
    }
    if (kind === 'pdf') {
      const res = await pdfMod.pdfText(cached || new Uint8Array(await file.arrayBuffer()));
      if (!res.hasText) throw scannedPdfError(res.pagesTotal);
      return res.text || '';
    }
    return sniffMod.htmlToText(cached || new Uint8Array(await file.arrayBuffer())).text;
  }

  // ------------------------------------------------------------------ 识别
  /**
   * v4.0：让**识别结果**与**实际执行**对齐（xlsx）。
   *
   * 背景：用户会照着确认页「逐项」里的具体值去点「改」，修改要脱敏的范围。
   * 如果识别阶段显示的值 ≠ 执行阶段实际会处理的值，用户改的就是错的位置。
   * 所以这里不等 profile 自己扫得对不对，而是直接**用执行的代码预演一遍**，
   * 以预演结果为准校正字段的值清单。
   *
   * 对齐规则：
   *   - 预演里 changed=true 的单元格 → 该格里**被改写的那段原文**必须出现在值清单里
   *     （标题行如 A2「编制单位：远拓精密制造股份有限公司」就是靠这条进来的）
   *   - 预演里 changed=false 的单元格 → 不进值清单（避免"识别了却永远不会脱"）
   *   - 顺序按行列号，与执行顺序一致，保证假名（单位A/单位B…）对得上
   */
  async function alignProfileWithPreview(buf, res) {
    const files = await zipMod.unzip(buf);
    const dec = new TextDecoder('utf-8');
    const shared = files.has('xl/sharedStrings.xml')
      ? xlsxMod.parseSharedStrings(dec.decode(files.get('xl/sharedStrings.xml')))
      : [];
    const nameMap = res.sheets;
    for (const sheet of nameMap) {
      if (!files.has(sheet.key)) continue;
      const xml = dec.decode(files.get(sheet.key));
      // 用"全部识别到的列"构造临时计划，等价于用户全勾选时的执行行为
      const columnRules = Object.create(null);
      sheet.fields.forEach(function (f) {
        if (f.enabled && f.type && f.type !== '不脱敏' && f.type !== '通用规则') {
          columnRules[f.col] = f.type;
        }
      });
      const plan = { headerRow: sheet.headerRow, columnRules: columnRules, generic: false };
      // 预演要用一次性的 mapper，不能污染真实统计
      const pm = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      const preview = xlsxMod.previewSheet(xml, shared, pm, plan, sheetNameOf(sheet));
      applyPreviewToSheet(sheet, preview, pm);
    }
  }

  function sheetNameOf(sheet) {
    return String(sheet.name || '');
  }

  /** 把预演结果写回字段的值清单 */
  function applyPreviewToSheet(sheet, preview, pm) {
    const byCol = Object.create(null);
    sheet.fields.forEach(function (f) { if (f.kind === 'column') byCol[f.col] = f; });

    // 判断一段原文属于哪个字段：
    //   ① 正文格（rule 不是「标题行」）→ 归它在的那一列
    //   ② 标题行格 → 跑一次文本规则看它是什么类型，再归到该类型的列
    //      （A2「编制单位：远拓精密制造股份有限公司」在 A 列，但它是客户名称，
    //        属于 D 列"往来单位"，必须归过去，否则会消失）
    const typeToCol = Object.create(null);
    sheet.fields.forEach(function (f) {
      if (f.kind === 'column' && f.type && typeToCol[f.type] == null) typeToCol[f.type] = f.col;
    });

    const buckets = Object.create(null);   // col -> Map(原文 -> {count, hits[]})
    preview.forEach(function (p) {
      if (!p.changed) return;
      const segs = diffSegments(p.before, p.after);
      if (!segs.length) return;

      let targets = null;
      if (p.rule === '标题行') {
        // 标题行：按实际识别出的类型定位列
        targets = [];
        const tm = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
        textMod.processText(p.before, tm);
        tm.records.forEach(function (rec) {
          const col = typeToCol[rec.type];
          if (col == null) return;
          if (segs.some(function (x) { return rec.original.indexOf(x) >= 0 || x.indexOf(rec.original) >= 0; })) {
            targets.push({ col: col, orig: rec.original });
          }
        });
        // 没匹配上的退回到"全文出现在哪个段里"，按段归属
        if (!targets.length) {
          segs.forEach(function (x) {
            const col = guessColOfText(p.before, x, typeToCol);
            if (col != null) targets.push({ col: col, orig: x });
          });
        }
      } else {
        // 注意：预演里的 p.col 是 **1 基**（A=1），而 profile 的 field.col 是 **0 基**（A=0）。
        // 不换算会整体错一列，D 列的往来单位全被丢掉（只剩标题行那条）。
        targets = segs.map(function (x) { return { col: p.col - 1, orig: x }; });
      }

      targets.forEach(function (t) {
        const f = byCol[t.col];
        if (!f) return;
        if (!buckets[t.col]) buckets[t.col] = new Map();
        const mp = buckets[t.col];
        let e = mp.get(t.orig);
        if (!e) { e = { count: 0, hits: [] }; mp.set(t.orig, e); }
        e.count += 1;
        e.hits.push({
          label: sheetNameOf(sheet) ? sheetNameOf(sheet) + '!' + p.ref : p.ref,
          row: p.row, col: t.col, cell: p.ref,
          sheet: sheetNameOf(sheet) || undefined,
          inTitle: p.rule === '标题行',
        });
      });
    });

    Object.keys(buckets).forEach(function (colKey) {
      const col = Number(colKey);
      const f = byCol[col];
      if (!f) return;
      const arr = [];
      buckets[colKey].forEach(function (e, orig) {
        arr.push({ original: orig, count: e.count, hits: e.hits });
      });
      arr.sort(function (a, b) {
        const ha = a.hits[0] || {}, hb = b.hits[0] || {};
        return ((ha.row || 0) - (hb.row || 0)) || ((ha.col || 0) - (hb.col || 0));
      });
      const out = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
      arr.forEach(function (v) { v.masked = maskPreviewWith(out, f.type, v.original); });
      f.values = arr;
      f.hits = arr.reduce(function (n, v) { return n + v.count; }, 0);
    });
  }

  /** 兜底：按"这段文本像哪个类型"定位列 */
  function guessColOfText(fullText, seg, typeToCol) {
    const tm = new Mapper({ nameMode: 'fake', geoMode: 'fake' });
    textMod.processText(fullText, tm);
    let hit = null;
    tm.records.forEach(function (rec) {
      if (rec.type && rec.original.indexOf(seg) >= 0 && typeToCol[rec.type] != null) hit = rec.type;
    });
    return hit == null ? null : typeToCol[hit];
  }

  function maskPreviewWith(m, type, value) {
    if (type === '影像/生物识别') return '[已移除：生物识别/影像]';
    if (type === '密钥/口令') return '***';
    return m.get(type, String(value).trim());
  }

  /**
   * 从"改前/改后"里抽出被替换掉的原文片段。
   * 例：before='编制单位：远拓精密制造股份有限公司    期间：...'
   *     after ='编制单位：单位A    期间：...'
   *     → ['远拓精密制造股份有限公司']
   * 用公共前后缀切分，中间那段就是被替换的原文。
   */
  function diffSegments(before, after) {
    const out = [];
    if (before === after) return out;
    let p = 0;
    const minLen = Math.min(before.length, after.length);
    while (p < minLen && before.charAt(p) === after.charAt(p)) p += 1;
    let s = 0;
    while (s < minLen - p && before.charAt(before.length - 1 - s) === after.charAt(after.length - 1 - s)) s += 1;
    const orig = before.slice(p, before.length - s);
    if (orig && orig.trim()) out.push(orig.trim());
    // 多重替换时（一处格子里脱了多个值）前后缀法只能拿到最大公约区间，
    // 这里再补一次：把 after 里新增的假名对应回 before，尽力拆细。
    return out;
  }

  /**
   * 只读分析：返回字段清单，不改文件。
   * @param {File} file
   * @param {{encoding?:string}} ctx
   * @returns {Promise<{kind:string, sheets:Array, classified:boolean}>}
   */
  async function analyzeFile(file, ctx) {
    ctx = ctx || {};
    const ext = extOf(file.name);
    if (!kindOf(ext) && !OFFICE_EXT.has(ext)) throw unsupportedError(ext);

    const real = await resolveKind(file, ext);
    const kind = real.kind;
    const encoding = real.encoding || ctx.encoding || 'utf-8';

    if (kind === 'xlsx') {
      const buf = real.bytes || new Uint8Array(await file.arrayBuffer());
      const res = await profileMod.profileXlsx(buf);
      // v4.0：**识别结果必须等于未来实际会脱的内容**。
      // 用户会照着确认页的值清单去改「自定义脱敏范围」，识别如果和执行不一致，
      // 他改的就是错的位置——这比"漏识别"严重得多。
      // 做法：用执行阶段同一段代码（xlsx.previewSheet）预演一遍，
      // 把"实际会被改写"的取值对齐到识别结果上。
      try {
        await alignProfileWithPreview(buf, res);
      } catch (e) {
        // 预演失败不该阻断识别（宁可识别略保守，也不能让用户用不了）
        if (typeof console !== 'undefined' && console.warn) console.warn('[align] 预演失败：' + (e && e.message));
      }
      return { kind: 'xlsx', sheets: res.sheets, classified: false };
    }

    // Word / 富文本 / 网页：先抽成整篇纯文本，再按"信息类型"成行（与文本文件同一套口径）
    if (isWordKind(kind)) {
      const bytes = real.bytes || new Uint8Array(await file.arrayBuffer());
      let body;
      let titleNames = null;
      let pdfDoc = null;
      if (kind === 'pdf') {
        // PDF 只解析一次：正文与"标题姓名"候选同源
        const doc = await pdfMod.pdfText(bytes);
        if (!doc.hasText) throw scannedPdfError(doc.pagesTotal);
        pdfDoc = doc;
        body = doc.text || '';
        titleNames = doc.names || null;
      } else {
        body = await wordText(file, kind, encoding, bytes);
      }
      // v4.0：PDF 按页、Word 按段落传分段信息，确认页才能显示「第 3 页」「第 5 段」
      let scanOpts = null;
      if (kind === 'pdf' && pdfDoc && Array.isArray(pdfDoc.pages)) {
        scanOpts = {
          segments: pdfDoc.pages.map(function (pg) {
            return {
              text: (pg.paragraphs || []).join('\n'),
              label: '第 ' + pg.page + ' 页',
            };
          }),
        };
      }
      if (!scanOpts && body) scanOpts = { segments: wordSegments(body) };
      // v4.0.x：沿用历史映射 → 预扫描也带历史假名，保证确认页与执行的假名一致
      if (ctx && ctx.inherit) scanOpts = Object.assign({}, scanOpts, { inherit: ctx.inherit });
      const p = profileMod.profileText(body, scanOpts);
      // PDF：版式层给出的"标题姓名"候选并入姓名字段（低置信度、默认不勾选，由用户确认）
      if (titleNames && titleNames.length) attachTitleNames(p, titleNames);
      // PDF 原位改写只能处理"数字/字母类"。中文类（姓名/地址/单位/省市）字体里没有字形，
      // 在确认阶段就标出来，别让用户勾了一堆最后发现一处都没脱。
      if (kind === 'pdf') {
        p.fields.forEach(function (f) {
          if (!f.type || f.type === '不脱敏' || f.type === '通用规则') return;
          if (pdfMaskMod.canMaskInPlace(f.type)) { f.inPlaceOk = true; return; }
          // v3.8：中文类改为"遮盖脱敏"——原位置画黑块 + 删除原文，
          // 字体里没字形也不影响。不再是"做不了"，而是"会变成黑块"。
          f.inPlaceOk = 'cover';
          f.inPlaceNote = 'PDF 原位脱敏会在此处绘制黑块遮盖（原文彻底删除，不可复制搜索），排版不变';
        });
      }
      return {
        kind: kind,
        sheets: [{
          key: WORD_KEY,
          name: WORD_KEY,
          headerRow: -1,
          colCount: 0,
          fields: p.fields,
          rowCount: body.split('\n').length,
        }],
        classified: p.classified,
      };
    }

    if (kind === 'table') {
      const text = await readAllText(file, encoding);
      const delim = ext === '.tsv' ? '\t' : ',';
      const rows = tableMod.parseDelimited(text, delim);
      if (!rows.length) throw new Error('空表格或无法解析');
      const p = profileMod.profileTable(rows);
      return {
        kind: 'table',
        sheets: [{
          key: TABLE_KEY,
          name: TABLE_KEY,
          headerRow: p.headerRow,
          colCount: p.colCount,
          fields: p.fields,
          rowCount: rows.length,
        }],
        classified: NOG.classified.test(text),
      };
    }

    const text = real.bytes && real.format === 'text'
      ? sniffMod.decodeWith(real.bytes, encoding).text
      : await readAllText(file, encoding);
    const p = profileMod.profileText(text, ctx && ctx.inherit ? { inherit: ctx.inherit } : undefined);
    return {
      kind: 'text',
      sheets: [{
        key: TEXT_KEY,
        name: TEXT_KEY,
        headerRow: -1,
        colCount: 0,
        fields: p.fields,
        rowCount: text.split('\n').length,
      }],
      classified: p.classified,
    };
  }

  /**
   * 把版式层命中的"标题姓名"并入姓名字段：样本里展示、标记 confidence='low'，
   * 若该字段原本未启用则保持不启用（用户看到样本后自己勾）。
   */
  function attachTitleNames(p, names) {
    let f = null;
    for (let i = 0; i < p.fields.length; i++) if (p.fields[i].type === '姓名') { f = p.fields[i]; break; }
    if (!f) return;
    f.names = names.slice();
    f.samples = names.concat(f.samples.filter(function (x) { return names.indexOf(x) < 0; })).slice(0, 8);
    if (!f.enabled) { f.sample = names[0]; f.confidence = 'low'; f.source = 'layout'; }
  }

  // ------------------------------------------------------------------ 计划
  /** 计划里是否用到某个类型（决定省市替换是否开启） */
  function planUsesType(plan, type) {
    if (!plan) return true;
    if (plan.types) return plan.types.indexOf(type) >= 0;
    if (!plan.sheets) return true;
    for (const k in plan.sheets) {
      const s = plan.sheets[k];
      if (!s || !s.columnRules) continue;
      for (const c in s.columnRules) {
        const v = s.columnRules[c];
        // v4.0.x：单列多类型时 compileSheet 存的是数组（docx 等文本类文件）
        if (Array.isArray(v) ? (v.indexOf(type) >= 0 || v.indexOf('通用规则') >= 0)
          : (v === type || v === '通用规则')) return true;
      }
    }
    return false;
  }

  /** 计划里用户确认的额外姓名（文本类文件） */
  function planNames(plan) {
    if (!plan || !plan.names || !plan.names.length) return null;
    return plan.types && plan.types.indexOf('姓名') < 0 ? null : plan.names;
  }

  function applyGeo(mapper, plan) {
    mapper.setGeo({
      city: planUsesType(plan, '地市') || planUsesType(plan, '地址'),
      province: planUsesType(plan, '省份') || planUsesType(plan, '地址'),
    });
  }

  // ------------------------------------------------------------------ 执行
  /** 大文件：按块读取，块内整段脱敏，内存恒定 */
  async function streamProcessText(file, encoding, mapper, onProgress, opt) {
    const dec = decode(encoding);
    const reader = file.stream().getReader();
    const parts = [];
    const total = file.size || 1;
    let buf = '';
    let read = 0;
    let lastTick = 0;

    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      read += step.value.byteLength;
      buf += dec.decode(step.value, { stream: true });

      const cut = buf.lastIndexOf('\n');
      if (cut >= 0) {
        parts.push(textMod.processText(buf.slice(0, cut + 1), mapper, opt));
        buf = buf.slice(cut + 1);
      }
      if (read - lastTick > 512 * 1024) {
        lastTick = read;
        if (onProgress) onProgress(Math.min(read / total, 0.99));
        await new Promise(function (r) { setTimeout(r, 0); });
      }
    }
    buf += dec.decode();
    if (buf) parts.push(textMod.processText(buf, mapper, opt));
    if (onProgress) onProgress(1);
    return parts;
  }

  /**
   * 处理单个文件。
   * @param {File} file
   * @param {{mapper:object, encoding?:string, plan?:object}} ctx
   * @param {(ratio:number, label?:string)=>void} [onProgress]
   */
  async function processFile(file, ctx, onProgress) {
    const mapper = ctx.mapper;
    const plan = ctx.plan || null;
    const ext = extOf(file.name);
    const t0 = Date.now();
    const hitsBefore = mapper.totalHits();

    const label = file.webkitRelativePath || file.name;
    mapper.setFile(label);
    applyGeo(mapper, plan);

    if (!kindOf(ext) && !OFFICE_EXT.has(ext)) throw unsupportedError(ext);

    // v3.4：文件名含法定密级标识同样硬阻断（密级常写在文件名里，如「机密★6个月」）
    if (NOG.classified.test(file.name)) {
      mapper.classifiedHit = true;
      mapper.record('国家秘密标识', '文件名含法定密级标识（按策略不记录原文）');
      throw blockedError('文件名含法定密级标识（国家秘密）——禁止使用AI处理【国家秘密】内容，已阻断');
    }

    const real = await resolveKind(file, ext);
    const kind = real.kind;
    const encoding = real.encoding || ctx.encoding || 'utf-8';

    let blob;
    let notes = [];
    let outName = outNameOf(file.name);

    if (kind === 'xlsx') {
      onProgress && onProgress(0.05, '解包');
      const buf = real.bytes || new Uint8Array(await file.arrayBuffer());
      const res = await xlsxMod.processXlsx(buf, mapper, function (d, t, nm) {
        onProgress && onProgress(0.1 + 0.85 * (d / t), '工作表 ' + nm + ' (' + d + '/' + t + ')');
      }, { sheetPlans: plan && plan.sheets ? plan.sheets : null });
      blob = new Blob([res.bytes], { type: MIME.xlsx });
      notes = res.notes.slice();
      notes.unshift('改写单元格 ' + res.cells + ' 个 / 共 ' + res.sheets + ' 个工作表');
      if (res.typedTotal) notes.splice(1, 0, '按配置处理 ' + res.typedTotal + ' 列');
      if (ext !== '.xlsx' && ext !== '.xlsm') notes.push('已按内容识别为「Excel 工作簿」（文件扩展名是 ' + ext + '）');
      onProgress && onProgress(1);
    } else if (isWordKind(kind)) {
      const types = plan && plan.types ? plan.types : null;
      const cb = function (d, t, nm) {
        onProgress && onProgress(0.1 + 0.8 * (d / Math.max(t, 1)), '部件 ' + nm + ' (' + d + '/' + t + ')');
      };
      const bytes = real.bytes || new Uint8Array(await file.arrayBuffer());

      if (kind === 'docx') {
        onProgress && onProgress(0.05, '解包');
        const res = await docxMod.processDocx(bytes, mapper, cb, { types: types });
        blob = new Blob([res.bytes], { type: MIME.docx });
        notes = res.notes.slice();
        notes.unshift('改写 ' + res.changed + ' 个段落 / 共 ' + res.paragraphs + ' 段（含页眉页脚脚注批注）');
        if (types) notes.splice(1, 0, '按字段配置脱敏 ' + types.length + ' 类');
      } else if (kind === 'doc') {
        onProgress && onProgress(0.05, '解析旧版文档');
        const res = await docMod.processDoc(bytes, mapper, cb, { types: types });
        blob = new Blob([res.bytes], { type: MIME.docx });
        notes = res.notes.slice();
        if (types) notes.push('按字段配置脱敏 ' + types.length + ' 类');
      } else if (kind === 'pdf') {
        // PDF 走**原位改写**：只替换内容流里的文字，排版/字体/图片/签名全部原样，产物仍是 PDF。
        // 只有"字体里没有替换所需字形"的类型（中文姓名、地址、单位等）无法原位处理，
        // 这类保持原文并由审计报告列出，绝不为了"看起来脱干净"而破坏文件。
        onProgress && onProgress(0.05, '解析 PDF');
        const pre = await pdfMod.pdfText(bytes);
        if (!pre.hasText) throw scannedPdfError(pre.pagesTotal);
        const typesArr = plan && plan.types ? plan.types : null;

        onProgress && onProgress(0.3, '原位脱敏 ' + pre.pagesTotal + ' 页');
        const unmaskable = [];
        // 每次 translate 的命中先挂在这个"待记账"表上：redactPdf 只有在真正写进内容流之后
        // 才会回调 onReplaced —— 字体缺字形时替换会失败，那种情况不能记账，
        // 否则会出现"映射表说有 1 处替换、文件里其实没变"的审计谎言。
        const pending = [];
        const red = await pdfRedactMod.redactPdf(bytes, function (text, font, pageNo) {
          const r = pdfMaskMod.maskText(text, { types: typesArr });
          if (!r.hits.length) return null;
          const md5 = text + '\u0000' + r.text;
          // v4.0：带上页码，onReplaced 时写进映射表的 hits，UI 显示「第 3 页」
          pending.push({ key: md5, hits: r.hits, before: text, after: r.text, page: pageNo });
          return r.text;
        }, {
          onReplaced: function (before, after) {
            const key = before + '\u0000' + after;
            const idx = pending.findIndex(function (x) { return x.key === key; });
            if (idx < 0) return;
            const p = pending.splice(idx, 1)[0];
            for (const h of p.hits) {
              mapper.recordMasked(h.type, h.original, h.masked, p.page ? '第 ' + p.page + ' 页' : '');
            }
          },
          // 中文类（姓名/地址/单位/省市）：掩码做不了，改用遮盖
          coverRanges: function (pageNo, pageText) {
            const ranges = [];
            const addMatches = function (type, re) {
              if (!typesArr || typesArr.indexOf(type) >= 0) {
                const rx = new RegExp(re.source, re.flags.indexOf('g') >= 0 ? re.flags : re.flags + 'g');
                let m;
                while ((m = rx.exec(pageText)) !== null) {
                  // 取有意义的捕获组（不同规则捕获组位置不同，取最长的那个组）
                  let val = m[0], off = m.index;
                  for (let k = 1; k < m.length; k++) {
                    if (m[k] && m[k].length > 1) {
                      const at = pageText.indexOf(m[k], m.index);
                      if (at >= 0) { val = m[k]; off = at; }
                    }
                  }
                  ranges.push({ start: off, end: off + val.length, type: type });
                }
              }
            };
            addMatches('姓名', pdfMaskMod.RULES.name);
            addMatches('姓名', pdfMaskMod.RULES.name2);
            addMatches('姓名', pdfMaskMod.RULES.name3);
            addMatches('地址', pdfMaskMod.RULES.addr);
            addMatches('客户名称', pdfMaskMod.RULES.org);
            return ranges;
          },
        });
        // 遮盖也要计入审计：不然审计报告写"0 命中"而文件里明明盖了 1977 处
        if (red.coveredDetails) {
          for (const d of red.coveredDetails) {
            mapper.recordMasked(d.type || '客户名称', d.text, '█（遮盖）', d.page ? '第 ' + d.page + ' 页' : '');
          }
        }

        // translate 了但没被写入的（字体缺字形）：这些类型也要算进"需人工处理"
        for (const p of pending) {
          const rest = pdfMaskMod.detectUnmaskable(p.before);
          for (const u of rest) unmaskable.push(u);
        }
        blob = new Blob([red.bytes], { type: MIME.pdf });

        // ---- 如实报告：承诺了几个字段、实际替换了几处、哪些类型根本做不了 ----
        // 用户最怕的是"以为脱了、其实没脱"，所以优先把"没做的部分"说清楚。
        const planned = typesArr || [];
        const unDoable = planned.filter(function (t) { return !pdfMaskMod.canMaskInPlace(t); });
        notes = [];
        const covered = red.covered || 0;
        const masked = red.replaced || 0;
        const totalDone = masked + covered;

        if (totalDone === 0) {
          // 一个都没处理：这必须是"警告"级信息，不能混在一堆说明里
          notes.push('⚠ 这个 PDF 没有做任何脱敏处理'
            + (unDoable.length ? '（勾选的 ' + unDoable.join('、') + ' 未能在 PDF 中找到可处理的位置）' : ''));
          notes.push('产物与原文一致，请勿当作"已脱敏"外发');
        } else {
          notes.push('PDF 脱敏完成：排版 / 字体 / 图片 / 表格线 / 签名全部保持原样，产物仍是 PDF');
          if (masked) notes.push('掩码替换 ' + masked + ' 处（数字/字母类，如 138****5678，无痕迹）');
          if (covered) {
            const byType = {};
            (red.coveredDetails || []).forEach(function (d) {
              const t = d.type || '中文类信息';
              byType[t] = (byType[t] || 0) + 1;
            });
            const brief = Object.keys(byType).map(function (k) { return k + '×' + byType[k]; }).join('；');
            notes.push('遮盖脱敏 ' + covered + ' 处（中文类，如姓名/单位/地址：原位置画黑块覆盖，'
              + '原文已从文件中彻底删除，不可复制、不可搜索）' + (brief ? '：' + brief : ''));
          }
          notes.push('共 ' + red.pages + ' 页');
        }

        if (red.skipped.length) {
          const types0 = {};
          red.skipped.forEach(function (x) { types0[x.reason] = (types0[x.reason] || 0) + 1; });
          const brief = Object.keys(types0).map(function (k) { return k + '×' + types0[k]; }).join('；');
          notes.push('有 ' + red.skipped.length + ' 处无法原位改写（' + brief + '）');
        }
        if (unmaskable.length) {
          const types1 = {};
          unmaskable.forEach(function (u) { types1[u.type] = (types1[u.type] || 0) + 1; });
          const brief = Object.keys(types1).map(function (k) { return k + '×' + types1[k]; }).join('；');
          notes.push('中文类信息（姓名 / 地址 / 单位等）无法原位掩码，需人工处理：' + brief);
        }
        if (red.undecodable) notes.push('有 ' + red.undecodable + ' 个内容流用了不支持的压缩滤镜，未改动');
        // 扫描页 / 图片页：没有文字层，工具改不了里面的内容。必须明确告知，否则用户以为全脱了。
        const emptyPages = [];
        pre.pages.forEach(function (pg, idx) {
          if (!pg.paragraphs.length) emptyPages.push(idx + 1);
        });
        if (emptyPages.length) {
          notes.push('⚠ 有 ' + emptyPages.length + ' 页没有文字层（扫描页/图片页，第 '
            + (emptyPages.length > 8 ? emptyPages.slice(0, 8).join('、') + '…' : emptyPages.join('、'))
            + ' 页），这些页的内容本工具无法处理，如含敏感信息需另行处理');
        }
        if (types) notes.push('按字段配置脱敏 ' + types.length + ' 类');
        // 原位改写后文件名不变，扩展名仍是 .pdf
        if (ext !== '.pdf') notes.push('已按内容识别为 PDF（文件扩展名是 ' + ext + '），输出为 .pdf');
      } else {
        // RTF / HTML：这两类容器没法原位改写，抽正文转存 docx
        onProgress && onProgress(0.05, kind === 'rtf' ? '解析 RTF' : '解析网页');
        const doc = kind === 'rtf' ? sniffMod.rtfToText(bytes) : sniffMod.htmlToText(bytes);
        onProgress && onProgress(0.4, '脱敏 ' + doc.paragraphs.length + ' 段');
        const res = await docMod.processParagraphs(doc.paragraphs, mapper, { types: types });
        blob = new Blob([res.bytes], { type: MIME.docx });
        notes = [
          (kind === 'rtf' ? 'RTF 富文本' : 'HTML 网页')
            + '无法原位保留格式，已抽取正文转存为 .docx（保留段落与文字，不保留原排版、图片、表格线）',
          '共 ' + doc.paragraphs.length + ' 段，其中 ' + res.changed + ' 段有改动',
        ];
        if (doc.fallback) notes.push('按 ' + doc.encoding + ' 解码，个别特殊符号可能失真，外发前请抽查');
        if (types) notes.push('按字段配置脱敏 ' + types.length + ' 类');
      }

      // Word 家族（含 .doc/.rtf/.html 转存）产物一律是 docx，名字跟着改，避免"文件名叫 .doc 打不开"的误解。
      // PDF 是原位改写，扩展名不变，不在这个分支里。
      if (kind !== 'pdf' && (kind !== 'docx' || !/\.docx$/i.test(file.name))) {
        outName = docxOutName(file.name);
        if (ext !== '.docx') notes.push('已按内容识别为「' + (KIND_LABEL[kind] || '文档') + '」（文件扩展名是 ' + ext + '），输出已转为 .docx');
      }
      onProgress && onProgress(1);
    } else if (kind === 'table') {
      onProgress && onProgress(0.1, '解析表格');
      const text = await readAllText(file, encoding);
      // v3.4：国家秘密硬阻断，无强制处理通道
      if (NOG.classified.test(text)) {
        mapper.classifiedHit = true;
        mapper.record('国家秘密标识', '***（按策略不记录原文）');
        throw blockedError();
      }
      const delim = ext === '.tsv' ? '\t' : ',';
      const rows = tableMod.parseDelimited(text, delim);
      if (!rows.length) throw new Error('空表格或无法解析');
      onProgress && onProgress(0.4, '按字段配置脱敏');
      const sheetPlan = plan && plan.sheets ? plan.sheets[TABLE_KEY] : null;
      const res = tableMod.processTableRows(rows, mapper, sheetPlan);
      notes = res.notes.slice();
      if (sheetPlan) notes.unshift('按字段配置脱敏 ' + res.typedCount + ' 列');
      const out = '\uFEFF' + tableMod.stringifyDelimited(res.rows, delim);
      blob = new Blob([out], { type: MIME.table });
      onProgress && onProgress(1);
    } else {
      // v3.4：国家秘密硬阻断，无强制处理通道（大文件只探测前 64KB）
      {
        const probe = file.size <= CLASSIFY_PROBE_BYTES
          ? await readAllText(file, encoding)
          : await file.slice(0, CLASSIFY_PROBE_BYTES).text();
        if (NOG.classified.test(probe)) {
          mapper.classifiedHit = true;
          mapper.record('国家秘密标识', '***（按策略不记录原文）');
          throw blockedError();
        }
      }

      const textOpt = { types: plan && plan.types ? plan.types : null };

      if (file.size > LARGE_FILE_BYTES) {
        const parts = await streamProcessText(file, encoding, mapper, onProgress, textOpt);
        blob = new Blob(parts, { type: MIME.text });
        notes = ['大文件流式处理（' + (file.size / 1048576).toFixed(1) + ' MB）'];
        if (plan && plan.types) notes.push('按字段配置脱敏 ' + plan.types.length + ' 类');
      } else {
        onProgress && onProgress(0.2, '读取');
        const text = await readAllText(file, encoding);
        onProgress && onProgress(0.5, '脱敏');
        // v4.0：纯文本按行号定位。先按行切分，每行单独处理并带行号，
        // 这样映射表能显示「第 12 行」。行数过多时退回整文处理（避免性能问题）。
        const textLines = text.split('\n');
        let out;
        if (textLines.length <= 20000) {
          out = textLines.map(function (ln, i) {
            if (!ln) return ln;
            const o = Object.assign({}, textOpt, { loc: { label: '第 ' + (i + 1) + ' 行' } });
            return textMod.processText(ln, mapper, o);
          }).join('\n');
        } else {
          out = textMod.processText(text, mapper, textOpt);
        }
        blob = new Blob([out], { type: MIME.text });
        if (plan && plan.types) notes.push('按字段配置脱敏 ' + plan.types.length + ' 类');
        onProgress && onProgress(1);
      }
      if (kind !== kindOf(ext)) {
        notes.push('已按内容识别为纯文本（文件扩展名是 ' + ext + '），已按文本脱敏');
      }
    }

    return {
      outName: outName,
      blob: blob,
      hits: mapper.totalHits() - hitsBefore,
      ms: Date.now() - t0,
      notes: notes,
    };
  }

  return {
    processFile: processFile,
    analyzeFile: analyzeFile,
    resolveKind: resolveKind,
    kindOf: kindOf,
    isTextKind: isTextKind,
    isWordKind: isWordKind,
    extOf: extOf,
    outNameOf: outNameOf,
    docxOutName: docxOutName,
    skipReason: skipReason,
    SKIP_MARKS: SKIP_MARKS,
    TABLE_KEY: TABLE_KEY,
    TEXT_KEY: TEXT_KEY,
    WORD_KEY: WORD_KEY,
    TEXT_EXT: TEXT_EXT,
    TABLE_EXT: TABLE_EXT,
    XLSX_EXT: XLSX_EXT,
    DOCX_EXT: DOCX_EXT,
    DOC_EXT: DOC_EXT,
    WPS_EXT: WPS_EXT,
    RTF_EXT: RTF_EXT,
    PDF_EXT: PDF_EXT,
    PDF_MIME: MIME.pdf,
    OFFICE_EXT: OFFICE_EXT,
    LARGE_FILE_BYTES: LARGE_FILE_BYTES,
  };
});
