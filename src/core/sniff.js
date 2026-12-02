/**
 * sniff.js —— 按文件真实内容判断格式（不信任扩展名）
 *
 * 现实里扩展名并不可靠：用户的 .doc 可能是 docx 改名、可能是 Word「另存为 Web 页」
 * 导出的 HTML、可能是 RTF，也可能就是 WPS 生成的复合文档；.wps 也可能其实是 docx。
 * 只看扩展名会把大量本来能处理的文件挡在门外（并以"不支持"告知用户）。
 *
 * 这里只做一件事：读前若干字节，按魔数（magic number）与开头若干行的特征判断真实容器：
 *   cfb   —— 复合文档（Word 97-2003 / WPS 文字 / Excel 97-2003 / 其它 OLE）
 *   zip   —— OOXML（docx / xlsx / 其它 zip），再用 zipNames() 看里面有没有 word/document.xml
 *   rtf   —— {\rtf 开头的富文本
 *   html  —— HTML（含 Word/WPS 导出的 Web 页、Domino 打印页）
 *   xml   —— 纯 XML（含 Word 2003 XML）
 *   text  —— 看起来就是文本
 *   binary—— 二进制垃圾（MZ 可执行、Office 锁文件残骸等）
 *
 * 同时提供两条"从伪装文件里取正文"的通道：htmlToText() 与 rtfToText()。
 * 取正文之后统一交给 pipeline 当作文本处理（脱敏后转存 docx），
 * 这样"能读出字"的文件一律能脱敏，而不是按容器格式逐个支持。
 *
 * v3.5 新增。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? { zip: require('./zip.js') }
      : { zip: (root.DZ = root.DZ || {}) }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  // CFB 复合文档魔数：D0 CF 11 E0 A1 B1 1A E1
  const CFB_SIG = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

  const LATIN1 = new TextDecoder('latin1');

  function startsWith(bytes, sig) {
    if (bytes.length < sig.length) return false;
    for (let i = 0; i < sig.length; i++) {
      if (bytes[i] !== sig[i]) return false;
    }
    return true;
  }

  // ------------------------------------------------------------ 魔数判定

  /**
   * 判断真实容器格式。
   * @param {Uint8Array} bytes
   * @returns {'pdf'|'cfb'|'zip'|'rtf'|'html'|'xml'|'text'|'binary'|'empty'}
   */
  function detectFormat(bytes) {
    if (!bytes || !bytes.length) return 'empty';
    if (startsWith(bytes, CFB_SIG)) return 'cfb';
    if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf';   // %PDF-
    // PK\x03\x04 本地头 / PK\x05\x06 空包 / PK\x07\x08 分卷
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
        (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) return 'zip';

    const head = LATIN1.decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    if (/^\s*\{\\rtf/i.test(head)) return 'rtf';

    const probe = head.replace(/^\uFEFF/, '').replace(/^\s+/, '');
    if (looksHtml(probe)) return 'html';
    if (looksXml(probe)) return 'xml';
    if (looksBinary(bytes, head)) return 'binary';
    return 'text';
  }

  function looksHtml(s) {
    if (!/<[a-zA-Z!/]/.test(s)) return false;
    return /^<!doctype\s+html/i.test(s) ||
      /^<!doctype/i.test(s) && /<html\b/i.test(s) ||
      /^<html\b/i.test(s) ||
      /<html\b/i.test(s) ||
      /<body\b/i.test(s) ||
      /<head\b/i.test(s) ||
      /<meta\b/i.test(s) ||
      /<table\b/i.test(s);
  }

  function looksXml(s) {
    if (/^<\?xml\b/i.test(s)) return true;
    // 没有声明但明显是 XML 文档（单个根元素 + 闭合）
    return /^<[a-zA-Z][\w:.-]*(\s[^>]*)?>/.test(s) && /<\/[a-zA-Z][\w:.-]*>\s*$/.test(s);
  }

  function looksBinary(bytes, head) {
    for (let i = 0; i < head.length; i++) {
      const c = head.charCodeAt(i);
      if (c === 0) return true;              // 文本里不会有 NUL
      if (c < 0x09) return true;
    }
    return false;
  }

  /**
   * zip 内部条目类型判定：靠中央目录里的文件名清单，不解压。
   * @param {Uint8Array|ArrayBuffer} bytes
   * @returns {'docx'|'xlsx'|'zip-other'|'zip-broken'}
   */
  function zipKind(bytes) {
    let names;
    try {
      names = deps.zip.zipNames(bytes);
    } catch (e) {
      return 'zip-broken';
    }
    if (!names || !names.length) return 'zip-broken';
    for (let i = 0; i < names.length; i++) {
      const n = names[i].toLowerCase();
      if (n === 'word/document.xml') return 'docx';
    }
    for (let i = 0; i < names.length; i++) {
      const n = names[i].toLowerCase();
      if (n === 'xl/workbook.xml') return 'xlsx';
    }
    return 'zip-other';
  }

  // ------------------------------------------------------------ 编码判定

  function normCharset(name) {
    const n = String(name || '').trim().toLowerCase();
    if (!n) return null;
    if (n === 'utf8' || n === 'utf-8' || n === 'unicode-1-1-utf-8') return 'utf-8';
    if (n === 'gb2312' || n === 'gbk' || n === 'gb18030' || n === 'x-gbk' || n === 'cp936') return 'gb18030';
    if (n === 'big5' || n === 'big5-hkscs' || n === 'cp950') return 'big5';
    if (n === 'utf-16' || n === 'utf-16le' || n === 'unicode') return 'utf-16le';
    if (n === 'utf-16be') return 'utf-16be';
    return n;
  }

  /**
   * 猜编码：BOM → 文档内声明的 charset → UTF-8 严格解码是否成立 → 退回 GB18030。
   * 中文环境的"伪 .doc / .htm"绝大多数是 GBK，这一步决定了它们能不能读出字。
   */
  function sniffCharset(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';

    const head = LATIN1.decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    let m = /<meta[^>]*charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head);
    if (m && normCharset(m[1])) return normCharset(m[1]);
    m = /<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/i.exec(head);
    if (m && normCharset(m[1])) return normCharset(m[1]);

    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return 'utf-8';
    } catch (e) {
      /* 不是合法 UTF-8，按中文环境最常见的 GBK 系处理 */
    }
    return 'gb18030';
  }

  function decodeWith(bytes, encoding) {
    const enc = normCharset(encoding) || 'utf-8';
    let text;
    try {
      text = new TextDecoder(enc).decode(bytes);
    } catch (e) {
      text = new TextDecoder('utf-8').decode(bytes);
      return { text: text.replace(/^\uFEFF/, ''), encoding: 'utf-8', fallback: true };
    }
    return { text: text.replace(/^\uFEFF/, ''), encoding: enc, fallback: false };
  }

  // ------------------------------------------------------------ 文本整理

  const ENTITIES = {
    nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
    ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–',
    hellip: '…', middot: '·', times: '×', divide: '÷', copy: '©', reg: '®',
    ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '', zwj: '',
  };

  function decodeEntities(s) {
    return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, function (all, body) {
      if (body.charAt(0) === '#') {
        const code = body.charAt(1) === 'x' || body.charAt(1) === 'X'
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
        if (isFinite(code) && code > 0 && code <= 0x10ffff) {
          try { return String.fromCodePoint(code); } catch (e) { return all; }
        }
        return all;
      }
      const v = ENTITIES[body.toLowerCase()];
      return v === undefined ? all : v;
    });
  }

  /** 把整篇文本切成"非空行"，与 doc.js 的段落口径一致（脱敏只关心有字的段） */
  function toParagraphs(text) {
    return String(text)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(function (t) { return t.replace(/[\t \u00a0\u3000]+/g, ' ').trim(); })
      .filter(function (t) { return t.length > 0; });
  }

  // ------------------------------------------------------------ HTML → 正文

  /**
   * 从 HTML（含 Word/WPS「另存为 Web 页」、Lotus Notes 打印页）抽正文。
   * @param {Uint8Array} bytes
   * @returns {{paragraphs:string[], text:string, encoding:string, fallback:boolean}}
   */
  function htmlToText(bytes) {
    const dec = decodeWith(bytes, sniffCharset(bytes));
    let s = dec.text;
    s = s.replace(/<!--[\s\S]*?-->/g, ' ');
    s = s.replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ');
    s = s.replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ');
    s = s.replace(/<xml\b[\s\S]*?<\/xml\s*>/gi, ' ');
    // 结构标签先换成换行/制表，保住表格的行列感
    s = s.replace(/<br\s*\/?>/gi, '\n');
    s = s.replace(/<\/(p|div|tr|h[1-6]|li|ul|ol|table|thead|tbody|section|article|blockquote|pre|title|head|body|html)\s*>/gi, '\n');
    s = s.replace(/<\/(td|th)\s*>/gi, '\t');
    s = s.replace(/<[^>]*>/g, ' ');
    s = decodeEntities(s);
    const paragraphs = toParagraphs(s);
    return { paragraphs: paragraphs, text: paragraphs.join('\n'), encoding: dec.encoding, fallback: dec.fallback };
  }

  // ------------------------------------------------------------ RTF → 正文

  /** URL 里的 \ansicpgN 对应到 TextDecoder 认得的编码名 */
  function codepageName(cp) {
    const n = parseInt(cp, 10);
    if (!isFinite(n)) return 'windows-1252';
    if (n === 936) return 'gb18030';
    if (n === 950) return 'big5';
    if (n === 932) return 'shift_jis';
    if (n === 949) return 'euc-kr';
    if (n === 1252 || n === 1250 || n === 1251 || n === 1253 || n === 1254 ||
        n === 1255 || n === 1256 || n === 1257 || n === 1258) return 'windows-' + n;
    if (n === 65001) return 'utf-8';
    if (n < 256) return 'windows-1252';
    if (n === 874) return 'windows-874';
    return 'windows-1252';
  }

  // 这些目的地是"元数据/字体表/图片"，里面的字不是正文，必须整段跳过
  const RTF_SKIP_DESTS = {
    fonttbl: 1, colortbl: 1, stylesheet: 1, info: 1, pict: 1, objdata: 1,
    filedata: 1, header: 1, footer: 1, footnote: 1, annotation: 1, xe: 1,
    tc: 1, bkmkstart: 1, bkmkend: 1, listtable: 1, listoverridetable: 1,
    rsidtbl: 1, generator: 1, datastore: 1, themedata: 1, colorschememapping: 1,
    latentstyles: 1, panose: 1, fldinst: 1, shppict: 1, nonpict: 1,
  };

  /**
   * 从 RTF 抽正文。
   * 处理 \\'hh 字节转义（按 \ansicpg 解码）、\uNNNN 与 \ucN 跳过、目的地整段跳过、
   * \par/\line 换行、\tab/\cell 制表。够用即可——目标是"能读出字来脱敏"，
   * 不追求还原排版。
   * @param {Uint8Array} bytes
   * @returns {{paragraphs:string[], text:string, encoding:string, fallback:boolean}}
   */
  function rtfToText(bytes) {
    const headAscii = LATIN1.decode(bytes.subarray(0, Math.min(bytes.length, 2048)));
    const cpMatch = /\\ansicpg(\d+)/.exec(headAscii);
    const encName = codepageName(cpMatch ? cpMatch[1] : 1252);
    let decoder;
    try {
      decoder = new TextDecoder(encName);
    } catch (e) {
      decoder = new TextDecoder('windows-1252');
    }

    const out = [];
    let pending = [];            // \'hh 攒下的原始字节，遇到普通字符时按 codepage 解码
    let depth = 0;
    let skipDepth = -1;          // >=0 表示正在跳过目的地
    let ucSkip = 1;              // \ucN
    let skipChars = 0;           // \uNNNN 之后要丢掉的替代字符数
    let afterBraceStar = false;

    function flushPending() {
      if (!pending.length) return;
      try {
        out.push(decoder.decode(new Uint8Array(pending)));
      } catch (e) {
        out.push(LATIN1.decode(new Uint8Array(pending)));
      }
      pending = [];
    }

    function emit(s) {
      flushPending();
      out.push(s);
    }

    const n = bytes.length;
    let i = 0;
    while (i < n) {
      const b = bytes[i];

      if (b === 0x7b) { // {
        depth++;
        i++;
        if (depth === 1) { afterBraceStar = false; }
        else afterBraceStar = false;
        // 看后面是不是 {\* 或已知目的地
        if (skipDepth < 0) {
          let j = i;
          while (j < n && (bytes[j] === 0x20 || bytes[j] === 0x0d || bytes[j] === 0x0a)) j++;
          if (bytes[j] === 0x5c && bytes[j + 1] === 0x2a) {
            skipDepth = depth;
            i = j + 2;
            afterBraceStar = true;
            continue;
          }
          if (bytes[j] === 0x5c) {
            let k = j + 1;
            let name = '';
            while (k < n && bytes[k] >= 0x61 && bytes[k] <= 0x7a) { name += String.fromCharCode(bytes[k]); k++; }
            if (name && RTF_SKIP_DESTS[name] === 1) {
              skipDepth = depth;
              i = k;
              continue;
            }
          }
        }
        continue;
      }

      if (b === 0x7d) { // }
        if (skipDepth >= 0 && depth === skipDepth) skipDepth = -1;
        depth = Math.max(0, depth - 1);
        i++;
        continue;
      }

      if (skipDepth >= 0) { i++; continue; }

      if (b === 0x5c) { // 反斜杠：控制字 / 控制符
        const c = bytes[i + 1];
        if (c === undefined) { i++; continue; }

        // 控制符：\\ \{ \} \~ \- \_ 以及 \'hh
        if (c === 0x5c) { emit('\\'); i += 2; continue; }
        if (c === 0x7b) { emit('{'); i += 2; continue; }
        if (c === 0x7d) { emit('}'); i += 2; continue; }
        if (c === 0x7e) { emit('\u00a0'); i += 2; continue; }
        if (c === 0x2d) { i += 2; continue; }
        if (c === 0x5f) { emit('-'); i += 2; continue; }
        if (c === 0x27) { // \'hh
          const hex = String.fromCharCode(bytes[i + 2] || 0, bytes[i + 3] || 0);
          const v = parseInt(hex, 16);
          if (isFinite(v)) pending.push(v);
          i += 4;
          continue;
        }
        if (c === 0x0d || c === 0x0a) { i += 2; continue; }
        if (c === 0x2a) { i += 2; continue; }

        // 控制字：字母串 + 可选负号数字 + 可选单个空格
        let j = i + 1;
        let word = '';
        while (j < n && ((bytes[j] >= 0x61 && bytes[j] <= 0x7a) || (bytes[j] >= 0x41 && bytes[j] <= 0x5a))) {
          word += String.fromCharCode(bytes[j]);
          j++;
        }
        let sign = 1;
        if (bytes[j] === 0x2d) { sign = -1; j++; }
        let num = 0;
        let hasNum = false;
        while (j < n && bytes[j] >= 0x30 && bytes[j] <= 0x39) {
          num = num * 10 + (bytes[j] - 0x30);
          hasNum = true;
          j++;
        }
        if (bytes[j] === 0x20) j++;
        const param = hasNum ? sign * num : null;

        if (word === 'u' && param !== null) {
          let code = param < 0 ? param + 65536 : param;
          emit(String.fromCharCode(code));
          skipChars = ucSkip;
          i = j;
          continue;
        }
        if (word === 'uc' && param !== null) {
          ucSkip = param;
          i = j;
          continue;
        }
        if (word === 'par' || word === 'line' || word === 'row') { emit('\n'); i = j; continue; }
        if (word === 'tab' || word === 'cell') { emit('\t'); i = j; continue; }
        if (word === 'emdash') { emit('—'); i = j; continue; }
        if (word === 'endash') { emit('–'); i = j; continue; }
        if (word === 'lquote') { emit('‘'); i = j; continue; }
        if (word === 'rquote') { emit('’'); i = j; continue; }
        if (word === 'ldblquote') { emit('“'); i = j; continue; }
        if (word === 'rdblquote') { emit('”'); i = j; continue; }
        if (word === 'bullet') { emit('·'); i = j; continue; }
        if (word === 'ansicpg' && param !== null) { i = j; continue; }
        // 其它控制字（\b \fs24 \cf1 之类）不影响文字，直接丢
        i = j;
        continue;
      }

      if (b === 0x0d || b === 0x0a) { i++; continue; }  // RTF 正文里的裸换行不是段落

      if (skipChars > 0) { skipChars--; i++; continue; }

      if (b < 0x20) { i++; continue; }

      // 普通 ASCII 字符
      flushPending();
      let chunk = '';
      while (i < n) {
        const d = bytes[i];
        if (d === 0x5c || d === 0x7b || d === 0x7d || d === 0x0d || d === 0x0a || d < 0x20) break;
        if (d < 0x80) { chunk += String.fromCharCode(d); i++; continue; }
        break;  // 交给高位字节路径
      }
      if (chunk) { out.push(chunk); continue; }

      if (bytes[i] >= 0x80) {
        // 裸高位字节（罕见的非标准 RTF），按 codepage 单字节解
        const one = [bytes[i]];
        i++;
        while (i < n && bytes[i] >= 0x80 && bytes[i] !== 0x5c && bytes[i] !== 0x7b && bytes[i] !== 0x7d) {
          one.push(bytes[i]);
          i++;
        }
        try {
          out.push(decoder.decode(new Uint8Array(one)));
        } catch (e) {
          out.push(LATIN1.decode(new Uint8Array(one)));
        }
        continue;
      }

      i++;
    }
    flushPending();

    const paragraphs = toParagraphs(out.join(''));
    return { paragraphs: paragraphs, text: paragraphs.join('\n'), encoding: encName, fallback: false };
  }

  // ------------------------------------------------------------ 人类可读

  const FORMAT_NAME = {
    pdf: 'PDF 文档',
    cfb: 'Word/WPS 复合文档（97-2003 结构）',
    zip: 'ZIP/OOXML 压缩包',
    rtf: 'RTF 富文本',
    html: 'HTML 网页',
    xml: 'XML 文档',
    text: '纯文本',
    binary: '二进制文件',
    empty: '空文件',
  };

  function formatName(fmt) {
    return FORMAT_NAME[fmt] || String(fmt);
  }

  return {
    detectFormat: detectFormat,
    zipKind: zipKind,
    sniffCharset: sniffCharset,
    htmlToText: htmlToText,
    rtfToText: rtfToText,
    toParagraphs: toParagraphs,
    decodeEntities: decodeEntities,
    formatName: formatName,
  };
});
