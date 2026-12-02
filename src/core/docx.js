/**
 * docx.js —— 零依赖 docx 读写（Word 2007+ / OOXML）
 *
 * docx 与 xlsx 同源：zip + 一堆 XML。文字全部躺在 <w:t> 里，
 * 但一个句子常被 Word 拆成多个 run（"1381" + "2345" + "678"），
 * 所以不能逐 <w:t> 做替换，必须先按**段落**把 run 拼回整句再处理。
 *
 * 策略：
 *   1. 逐个 <w:p> 段落，把其中所有 <w:t> 的文本拼成一句；
 *   2. 对整句跑 processText（规则与文本文件完全一致）；
 *   3. 用「公共前缀 / 公共后缀」定位改动区间，把新文本写回原 run，
 *      其余 run 被覆盖的字符清空 —— 段落内未受影响的格式（加粗、字号）尽量保留；
 *   4. 只重写真正改过的 XML 部件，图片、样式、页眉页脚关系、其余节点原样不动。
 *
 * 处理范围：正文 + 页眉 + 页脚 + 脚注 + 尾注 + 批注。
 *
 * v3.3 新增。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? {
        zip: require('./zip.js'), text: require('./text.js'), rules: require('./rules.js'),
      }
      : { zip: (root.DZ = root.DZ || {}), text: root.DZ, rules: root.DZ }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const unzip = deps.zip.unzip;
  const createZip = deps.zip.createZip;
  const processText = deps.text.processText;
  const NOG = deps.rules.NOG;

  const DEC = new TextDecoder('utf-8');
  const ENC = new TextEncoder();

  /** 参与脱敏的部件：正文、页眉、页脚、脚注、尾注、批注 */
  const PART_RE = /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/i;

  const MAIN_PART = 'word/document.xml';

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

  // ------------------------------------------------------------ 段落扫描

  // <w:p> / <w:p 属性> / </w:p> / <w:p/>
  const RE_P = /<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>|<\/w:p>/g;

  /**
   * 遍历每个段落（含嵌套在文本框里的段落），回调给出 [start, end)。
   * 用深度计数而不是非贪婪正则：文本框的 <w:txbxContent> 里还会再套 <w:p>。
   */
  function eachParagraph(xml, cb) {
    RE_P.lastIndex = 0;
    let depth = 0;
    let start = -1;
    let m;
    while ((m = RE_P.exec(xml)) !== null) {
      const tag = m[0];
      if (tag === '</w:p>') {
        if (depth > 0) depth -= 1;
        if (depth === 0 && start >= 0) {
          cb(start, RE_P.lastIndex);
          start = -1;
        }
        continue;
      }
      if (tag.charAt(tag.length - 2) === '/') {      // <w:p/>
        if (depth === 0) cb(m.index, RE_P.lastIndex);
        continue;
      }
      if (depth === 0) start = m.index;
      depth += 1;
    }
    // 容错：标签不闭合时把尾巴当一段
    if (depth !== 0 && start >= 0) cb(start, xml.length);
  }

  // <w:t>文字</w:t> 或 <w:t/>
  const RE_T = /<w:t(\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:t(\s[^>]*)?\/>/g;

  /** 取段落里的全部 <w:t> 节点及其偏移 */
  function textNodes(pXml) {
    const nodes = [];
    RE_T.lastIndex = 0;
    let m;
    while ((m = RE_T.exec(pXml)) !== null) {
      const raw = m[0];
      if (m[3] !== undefined) {                       // 自闭合 <w:t/>
        nodes.push({ start: m.index, end: m.index + raw.length, openEnd: m.index + raw.length, inner: '', text: '' });
        continue;
      }
      const openEnd = m.index + raw.indexOf('>') + 1;
      const closeStart = raw.lastIndexOf('</w:t>');
      const inner = raw.slice(raw.indexOf('>') + 1, closeStart);
      nodes.push({
        start: m.index, end: m.index + raw.length,
        openEnd: openEnd, closeStart: m.index + closeStart,
        inner: inner, text: unescapeXml(inner),
      });
    }
    return nodes;
  }

  /** 段落纯文本（把 run 拼回整句） */
  function paragraphText(pXml) {
    const nodes = textNodes(pXml);
    let s = '';
    for (let i = 0; i < nodes.length; i++) s += nodes[i].text;
    return s;
  }

  // ------------------------------------------------------------ 段落改写

  /**
   * 对单个段落做脱敏，返回新 XML；无改动返回 null。
   * @param {string} pXml 段落原始 XML
   * @param {object} mapper
   * @param {Set<string>|null} types
   */
  function maskParagraph(pXml, mapper, types, paraNo) {
    const nodes = textNodes(pXml);
    if (!nodes.length) return null;

    let full = '';
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].g = full.length;
      full += nodes[i].text;
    }
    if (!full.trim()) return null;

    // v4.1：带段落号，映射表显示「第 N 段」
    const loc = paraNo ? { label: '第 ' + paraNo + ' 段' } : undefined;
    const opt = types ? { types: types, loc: loc } : { loc: loc };
    const masked = processText(full, mapper, opt);
    if (masked === full) return null;

    // ---- 公共前缀 / 公共后缀，得到改动区间 [p, q) 与新文本 middle ----
    const minLen = Math.min(full.length, masked.length);
    let p = 0;
    while (p < minLen && full.charCodeAt(p) === masked.charCodeAt(p)) p += 1;
    let s = 0;
    while (s < minLen - p &&
      full.charCodeAt(full.length - 1 - s) === masked.charCodeAt(masked.length - 1 - s)) s += 1;
    const q = full.length - s;
    const middle = masked.slice(p, masked.length - s);

    // 插入位置落在那一个 run 上
    let target = nodes.length - 1;
    for (let i = 0; i < nodes.length; i++) {
      if (p >= nodes[i].g && p < nodes[i].g + nodes[i].text.length) { target = i; break; }
    }

    let out = '';
    let last = 0;
    let touched = 0;

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n.text) continue;                          // 空 run 不动
      const g = n.g;
      const len = n.text.length;
      let t = '';
      for (let j = g; j < g + len; j++) {
        if (j === p) t += middle;
        if (j < p || j >= q) t += n.text.charAt(j - g);
      }
      if (i === target && p >= g + len) t += middle;  // 纯追加（改在段尾）
      if (t === n.text) continue;

      let open = pXml.slice(n.start, n.openEnd);
      if (!/xml:space=/.test(open) && t !== t.trim()) {
        open = open.replace(/^<w:t/, '<w:t xml:space="preserve"');
      }

      out += pXml.slice(last, n.start) + open + escapeXml(t) + '</w:t>';
      last = n.end;
      touched += 1;
    }

    if (!touched) return null;
    out += pXml.slice(last);
    return out;
  }

  /**
   * 处理一个 XML 部件。
   * @returns {{xml:string, changed:number, paragraphs:number}}
   */
  function processPartXml(xml, mapper, types) {
    let out = '';
    let last = 0;
    let changed = 0;
    let total = 0;

    eachParagraph(xml, function (start, end) {
      total += 1;
      const masked = maskParagraph(xml.slice(start, end), mapper, types, total);
      if (masked === null) return;
      out += xml.slice(last, start) + masked;
      last = end;
      changed += 1;
    });

    if (!changed) return { xml: xml, changed: 0, paragraphs: total };
    out += xml.slice(last);
    return { xml: out, changed: changed, paragraphs: total };
  }

  // ------------------------------------------------------------ 纯文本抽取

  /** 从 document.xml 抽纯文本：一段一行，供字段识别使用 */
  function xmlToPlain(xml) {
    const lines = [];
    eachParagraph(xml, function (start, end) {
      lines.push(paragraphText(xml.slice(start, end)));
    });
    return lines.join('\n');
  }

  function partPaths(files) {
    const names = [];
    files.forEach(function (_v, k) {
      if (PART_RE.test(k)) names.push(k);
    });
    names.sort(function (a, b) {
      if (a === MAIN_PART) return -1;
      if (b === MAIN_PART) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    return names;
  }

  /**
   * 只读：取 docx 正文纯文本（识别阶段用）。
   * @param {ArrayBuffer|Uint8Array} input
   * @returns {Promise<{text:string, paragraphs:number}>}
   */
  async function docxText(input) {
    const files = await unzip(input);
    const main = files.get(MAIN_PART);
    if (!main) throw new Error('文件里未找到 word/document.xml，可能不是标准 docx');
    const xml = DEC.decode(main);
    const text = xmlToPlain(xml);
    return { text: text, paragraphs: text ? text.split('\n').length : 0 };
  }

  // ------------------------------------------------------------ 主流程

  function blockedError(detail) {
    const err = new Error(detail || '文档内命中法定密级标识（国家秘密）——禁止使用AI处理【国家秘密】内容，已阻断且无强制处理通道');
    err.code = 'BLOCKED';
    return err;
  }

  /**
   * 按计划脱敏 docx。
   * @param {ArrayBuffer|Uint8Array} input
   * @param {object} mapper
   * @param {(done:number,total:number,label:string)=>void} [onProgress]
   * @param {{types?:string[]|Set<string>|null}} [opts]
   */
  async function processDocx(input, mapper, onProgress, opts) {
    opts = opts || {};
    const files = await unzip(input);
    if (!files.has(MAIN_PART)) throw new Error('文件里未找到 word/document.xml，可能不是标准 docx');

    const types = opts.types
      ? (opts.types instanceof Set ? opts.types : new Set(opts.types))
      : null;

    const paths = partPaths(files);

    // 国家秘密标识预检（v3.4：硬阻断，无强制处理通道）：一次扫完，避免白干一场
    let classified = false;
    for (let i = 0; i < paths.length; i++) {
      const plain = xmlToPlain(DEC.decode(files.get(paths[i])));
      if (NOG.classified.test(plain)) { classified = true; break; }
    }
    if (classified) {
      mapper.classifiedHit = true;
      mapper.record('国家秘密标识', '***（按策略不记录原文）');
      throw blockedError();
    }

    const replaced = new Map();
    let changedParas = 0;
    let totalParas = 0;

    for (let i = 0; i < paths.length; i++) {
      const name = paths[i];
      const res = processPartXml(DEC.decode(files.get(name)), mapper, types);
      totalParas += res.paragraphs;
      if (res.changed) {
        replaced.set(name, ENC.encode(res.xml));
        changedParas += res.changed;
      }
      if (onProgress) {
        onProgress(i + 1, paths.length, name.replace(/^word\//, '').replace(/\.xml$/i, ''));
      }
      await Promise.resolve();
    }

    const entries = [];
    files.forEach(function (data, name) {
      entries.push({ name: name, data: replaced.has(name) ? replaced.get(name) : data });
    });
    const bytes = await createZip(entries);

    const notes = [];
    if (!changedParas) notes.push('未命中任何需脱敏内容，输出与原文一致');

    return {
      bytes: bytes,
      changed: changedParas,
      paragraphs: totalParas,
      parts: paths.length,
      notes: notes,
    };
  }

  // ------------------------------------------------------------ 生成 docx

  const A4 = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1418" w:bottom="1440" w:left="1418"' +
    ' w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>';

  function docxDocumentXml(paragraphs) {
    const body = paragraphs.map(function (t) {
      const s = escapeXml(t);
      if (!s) return '<w:p/>';
      const preserve = s !== s.trim() ? ' xml:space="preserve"' : '';
      return '<w:p><w:r><w:t' + preserve + '>' + s + '</w:t></w:r></w:p>';
    }).join('');
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<w:body>' + body + A4 + '</w:body></w:document>';
  }

  const CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>';

  const ROOT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';

  /**
   * 用段落数组生成一个最小可用的 docx。
   * 用途：旧版 .doc 无法原位写回，转存成 docx 交付。
   * @param {string[]} paragraphs
   * @returns {Promise<Uint8Array>}
   */
  async function buildDocx(paragraphs) {
    return createZip([
      { name: '[Content_Types].xml', data: ENC.encode(CONTENT_TYPES) },
      { name: '_rels/.rels', data: ENC.encode(ROOT_RELS) },
      { name: 'word/document.xml', data: ENC.encode(docxDocumentXml(paragraphs)) },
    ]);
  }

  return {
    processDocx: processDocx,
    docxText: docxText,
    buildDocx: buildDocx,
    processPartXml: processPartXml,
    maskParagraph: maskParagraph,
    eachParagraph: eachParagraph,
    paragraphText: paragraphText,
    xmlToPlain: xmlToPlain,
  };
});
