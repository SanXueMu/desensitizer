/**
 * restore-ui.js —— 「还原」面板的交互层
 *
 * 与 app.js 完全解耦：自己取自己的 DOM，自己管自己的状态，
 * 只共用 window.DZ 上的 core 模块。
 *
 * 流程：载入映射表 → 选待还原文件（自动算覆盖率）→ 开始还原 → 下载 + 报告
 */
(function () {
  'use strict';

  const DZ = window.DZ;
  const $ = function (id) { return document.getElementById(id); };

  if (!DZ || !DZ.parseMappingCSV) return;   // 核心模块没加载成功就不接管

  const el = {
    tabs: $('tabs'),
    paneMask: $('paneMask'),
    paneRestore: $('paneRestore'),
    tabsHint: $('tabsHint'),

    mapDrop: $('mapDrop'), mapPicker: $('mapPicker'), mapInfo: $('mapInfo'),
    sealUnlock: $('sealUnlock'), sealCount: $('sealCount'),
    sealUnlockPass: $('sealUnlockPass'), btnUnlock: $('btnUnlock'), unlockTip: $('unlockTip'),
    fileDrop: $('fileDrop'), filePicker: $('filePicker'),
    notice: $('restoreNotice'), list: $('restoreList'),
    btnRestore: $('btnRestore'), btnClear: $('btnRestoreClear'),

    report: $('restoreReport'), reportHint: $('reportHint'),
    stats: $('restoreStats'), detail: $('restoreDetail'), warn: $('restoreWarn'),
    btnPackAll: $('btnPackAll'),
  };

  const state = {
    restorer: null,
    mapName: '',
    mapEntries: null,     // 映射表原始条目，解锁时要重新解一遍
    sealedCount: 0,       // 其中加密的条数
    unlocked: false,      // 是否已成功解密
    files: [],
    busy: false,
    lastResults: null,    // v4.0.x：最近一次还原结果，「全部打包下载」用
  };

  // v4.0：还原支持的文件类型与脱敏侧同步。
  // 原来只认纯文本白名单，docx/xlsx/doc/rtf 一律被拒（用户实际场景救不回来）。
  // 现在交给 core 的 canRestore 统一判断，避免两边清单各写一份、日久失同步。
  // PDF 明确不支持：文字版走黑框遮盖，原文已从文件里删掉，无可还原锚点。
  function extOf2(name) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }
  function acceptedFile(name) {
    const e = extOf2(name);
    if (!e) return false;
    if (DZ.canRestore) return DZ.canRestore(e);
    return TEXT_EXT.test(name);          // 兜底：旧 core 没有 canRestore 时的行为
  }
  const TEXT_EXT = /\.(txt|md|markdown|json|log|html|htm|xml|sql|ya?ml|ini|conf|cfg|properties|csv|tsv|js|ts|py|java|sh|bat|ps1)$/i;

  // ------------------------------------------------------------------ 工具

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function extOf(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? '' : name.slice(i).toLowerCase();
  }

  function dieExt(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? '' : name.slice(i);
  }

  function baseName(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? name : name.slice(0, i);
  }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  function notice(text, kind) {
    el.notice.textContent = text;
    el.notice.className = 'notice' + (kind ? ' ' + kind : '');
    el.notice.hidden = false;
  }

  function clearNotice() { el.notice.hidden = true; }

  /**
   * 从 Office（xlsx/docx）的 ZIP 包里抽出可见文本。
   * **关键**：xlsx/docx 是 ZIP 压缩包，直接当文本按 UTF-8 解出来是二进制乱码，
   * 匹配率必然 0%——这正是"txt 匹配 100%、xlsx 匹配 0%"的根因。
   */
  async function extractOfficeText(buf) {
    // 注意：zip.js 是 Object.assign 挂到 DZ 上的，导出的是 DZ.unzip / DZ.createZip，
    // **没有 DZ.zip.unzip**（早期写成 DZ.zip.unzip 会恒为 undefined，
    // 于是这里直接 return null → 回退乱码文本 → xlsx 永远匹配 0%）。
    const unzip = DZ.unzip || (DZ.zip && DZ.zip.unzip);
    if (typeof unzip !== 'function') return null;
    let files;
    try { files = await unzip.call(DZ, buf); } catch (e) { return null; }
    const dec = new TextDecoder('utf-8');
    const parts = [];
    // xlsx：先拿共享字符串表，再扫每个工作表取 t="s" 的索引
    const sst = files.get('xl/sharedStrings.xml');
    const shared = [];
    if (sst) {
      const xml = dec.decode(sst);
      const re = /<si>([\s\S]*?)<\/si>/g;
      let m;
      while ((m = re.exec(xml))) {
        let t = '';
        const tr = /<t[^>]*>([\s\S]*?)<\/t>/g;
        let m2;
        while ((m2 = tr.exec(m[1]))) t += m2[1];
        shared.push(t);
      }
    }
    for (const name of files.keys()) {
      if (/^xl\/worksheets\/sheet[^/]*\.xml$/.test(name)) {
        const xml = dec.decode(files.get(name));
        const re = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
        let m;
        while ((m = re.exec(xml))) {
          const attr = m[1] || '';
          const body = m[2] || '';
          // ① 内联字符串 t="inlineStr"：<is><t>文本</t></is>
          //    WPS/部分导出工具的 xlsx **全部单元格都是这种**，不处理就会漏掉整列数据
          if (/t="inlineStr"/.test(attr)) {
            const ir = /<t[^>]*>([\s\S]*?)<\/t>/g;
            let t = '', m2;
            while ((m2 = ir.exec(body))) t += m2[1];
            if (t) parts.push(t);
            continue;
          }
          const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
          if (!vm) continue;
          // ② 共享字符串 t="s"：<v>索引</v> → shared[索引]
          if (/t="s"/.test(attr)) {
            const v = shared[parseInt(vm[1], 10)];
            if (v !== undefined) parts.push(v);
          } else {
            // ③ 数字/其他：直接用值
            parts.push(vm[1]);
          }
        }
      } else if (/^word\/document\.xml$/.test(name)) {
        const xml = dec.decode(files.get(name));
        const re = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
        let m;
        while ((m = re.exec(xml))) parts.push(m[1]);
      } else if (/^word\/(header|footer)\d*\.xml$/.test(name)) {
        const xml = dec.decode(files.get(name));
        const re = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
        let m;
        while ((m = re.exec(xml))) parts.push(m[1]);
      }
    }
    return parts.length ? parts.join('\n') : null;
  }

  /**
   * 读文本：先看 BOM，再按严格 UTF-8 试，失败退 GBK。
   * Excel 另存的 CSV 在中文 Windows 上多为 GBK，这一步不能省。
   * Office 二进制格式（xlsx/docx）先解包取文本，否则只会得到乱码。
   */
  async function readText(file) {
    const buf = new Uint8Array(await file.arrayBuffer());
    // ZIP 魔数 50 4B 03 04 → 多半是 xlsx/docx，先解包
    if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4B &&
        buf[2] === 0x03 && buf[3] === 0x04) {
      const t = await extractOfficeText(buf);
      if (t !== null) return { text: t, encoding: 'office(zip)' };
    }
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
      return { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf), encoding: 'utf-8' };
    }
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
      return { text: new TextDecoder('utf-16le', { ignoreBOM: true }).decode(buf), encoding: 'utf-16le' };
    }
    if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
      return { text: new TextDecoder('utf-16be', { ignoreBOM: true }).decode(buf), encoding: 'utf-16be' };
    }
    try {
      return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf), encoding: 'utf-8' };
    } catch (e) {
      try {
        return { text: new TextDecoder('gbk', { ignoreBOM: true }).decode(buf), encoding: 'gbk' };
      } catch (e2) {
        return { text: new TextDecoder('utf-8').decode(buf), encoding: 'utf-8(回退)' };
      }
    }
  }

  // ------------------------------------------------------------------ Tab

  function switchPane(name) {
    const isRestore = name === 'restore';
    el.paneMask.hidden = isRestore;
    el.paneRestore.hidden = !isRestore;

    Array.prototype.forEach.call(el.tabs.querySelectorAll('.tab'), function (b) {
      const on = b.dataset.pane === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });

    el.tabsHint.textContent = isRestore
      ? '依据映射表把脱敏值换回原文'
      : '';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  el.tabs.addEventListener('click', function (ev) {
    const btn = ev.target.closest('.tab');
    if (btn) switchPane(btn.dataset.pane);
  });

  // ------------------------------------------------------------------ 映射表

  async function loadMapping(file) {
    clearNotice();
    let text;
    try {
      const r = await readText(file);
      text = r.text;
    } catch (e) {
      notice('读取映射表失败：' + e.message, 'bad');
      return;
    }

    const parsed = DZ.parseMappingCSV(text);
    if (!parsed.entries.length) {
      notice('这个 CSV 里没读到映射记录。请确认是本工具导出的「脱敏对应关系表.csv」。', 'bad');
      return;
    }

    state.mapEntries = parsed.entries;
    state.mapName = file.name;
    state.sealedCount = DZ.countSealed ? DZ.countSealed(parsed.entries) : 0;
    state.unlocked = false;

    // 加密条目在解密前不可用，先按当前状态建一次索引把基础信息展示出来
    applyEntries(parsed.entries, parsed.entries.length);

    if (state.sealedCount > 0) {
      el.sealUnlock.hidden = false;
      el.sealCount.textContent = String(state.sealedCount);
      el.sealUnlockPass.value = '';
      setUnlockTip('口令只在当前页面内存中使用，不写入任何文件。', '');
      el.sealUnlockPass.focus();
    } else {
      el.sealUnlock.hidden = true;
    }
  }

  /** 用给定条目重建还原索引，并刷新映射表信息与各文件覆盖率 */
  function applyEntries(entries, total) {
    state.restorer = DZ.buildRestorer(entries);
    renderMapInfo(total, state.restorer);
    // 覆盖率依赖具体条目，解锁后必须作废重算
    state.files.forEach(function (it) { it.coverage = null; });
    renderList();
    inspectAll();
    el.btnRestore.disabled = !(state.files.length && state.restorer);
    el.report.hidden = true;
  }

  function setUnlockTip(text, kind) {
    el.unlockTip.textContent = text;
    el.unlockTip.className = 'seal-unlock-tip' + (kind ? ' ' + kind : '');
  }

  async function unlockSecrets() {
    if (!state.mapEntries || !state.sealedCount) return;
    const pass = el.sealUnlockPass.value || '';
    if (!pass) {
      setUnlockTip('请输入封存时设置的口令。', 'bad');
      el.sealUnlockPass.focus();
      return;
    }
    if (!DZ.openEntries) {
      setUnlockTip('核心模块缺少解密能力，请确认使用的是 v3.2 及以上版本。', 'bad');
      return;
    }

    el.btnUnlock.disabled = true;
    setUnlockTip('正在解密…', '');
    try {
      const res = await DZ.openEntries(state.mapEntries, pass);
      if (res.opened === 0) {
        // GCM 认证失败时全部条目都会失败，这基本只能是口令错
        setUnlockTip('口令不正确，或映射表已被改动。' + (res.failed[0] ? '' : ''), 'bad');
        return;
      }
      state.unlocked = true;
      applyEntries(res.entries, res.entries.length);
      const miss = res.failed.length;
      setUnlockTip(
        '已解出 ' + res.opened + ' 条密钥原文' +
        (miss ? '，另有 ' + miss + ' 条解密失败（口令不一致或内容被改动），保持原样。' : '。'),
        miss ? 'bad' : 'ok'
      );
    } catch (e) {
      setUnlockTip('解密出错：' + e.message, 'bad');
    } finally {
      el.btnUnlock.disabled = false;
    }
  }

  function renderMapInfo(total, restorer) {
    const sure = restorer.unique.length;
    const amb = restorer.ambiguous.length;
    const skip = restorer.skipped.length;

    el.mapInfo.hidden = false;
    el.mapInfo.innerHTML = '';

    const title = document.createElement('div');
    title.className = 'map-title';
    title.textContent = state.mapName;
    el.mapInfo.appendChild(title);

    const row = document.createElement('div');
    row.className = 'map-chips';
    row.innerHTML =
      '<span class="mchip">共 ' + total + ' 条</span>' +
      '<span class="mchip ok">可还原 ' + sure + '</span>' +
      '<span class="mchip' + (amb ? ' warn' : '') + '">有歧义 ' + amb + '</span>' +
      '<span class="mchip mute">不参与 ' + skip + '</span>';
    el.mapInfo.appendChild(row);

    if (skip) {
      const reasons = {};
      restorer.skipped.forEach(function (s) {
        reasons[s.reason] = (reasons[s.reason] || 0) + 1;
      });
      const p = document.createElement('div');
      p.className = 'map-reason';
      p.textContent = '不参与还原：' + Object.keys(reasons).map(function (k) {
        return k + ' ' + reasons[k] + ' 条';
      }).join('　');
      el.mapInfo.appendChild(p);
    }

    if (restorer.warnings.length) {
      const p2 = document.createElement('div');
      p2.className = 'map-reason warn';
      p2.textContent = restorer.warnings.join(' ');
      el.mapInfo.appendChild(p2);
    }
  }

  el.mapDrop.addEventListener('click', function () { el.mapPicker.click(); });
  el.btnUnlock.addEventListener('click', unlockSecrets);
  el.sealUnlockPass.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter') { ev.preventDefault(); unlockSecrets(); }
  });
  el.mapPicker.addEventListener('change', function (ev) {
    const f = ev.target.files && ev.target.files[0];
    if (f) loadMapping(f);
    ev.target.value = '';
  });
  bindDrop(el.mapDrop, function (files) {
    const f = files.filter(function (x) { return /\.csv$/i.test(x.name); })[0] || files[0];
    if (f) loadMapping(f);
  });

  // ------------------------------------------------------------------ 文件

  function bindDrop(node, handler) {
    ['dragenter', 'dragover'].forEach(function (t) {
      node.addEventListener(t, function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        node.classList.add('over');
      });
    });
    ['dragleave', 'drop'].forEach(function (t) {
      node.addEventListener(t, function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (t === 'dragleave' && node.contains(ev.relatedTarget)) return;
        node.classList.remove('over');
      });
    });
    node.addEventListener('drop', function (ev) {
      const dt = ev.dataTransfer;
      if (dt && dt.files && dt.files.length) handler(Array.prototype.slice.call(dt.files));
    });
    node.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); node.click(); }
    });
  }

  el.fileDrop.addEventListener('click', function () { el.filePicker.click(); });
  el.filePicker.addEventListener('change', function (ev) {
    addFiles(Array.prototype.slice.call(ev.target.files || []));
    ev.target.value = '';
  });
  bindDrop(el.fileDrop, addFiles);

  function addFiles(list) {
    let rejected = 0;
    let pdfSkipped = 0;
    list.forEach(function (f) {
      // v4.0：类型判断集中到 core.canRestore，与脱敏侧保持同步
      if (!acceptedFile(f.name)) {
        rejected++;
        if (/\.pdf$/i.test(f.name)) pdfSkipped++;
        return;
      }
      if (state.files.some(function (x) { return x.file === f; })) return;
      state.files.push({
        file: f,
        name: f.name,
        size: f.size,
        delim: extOf(f.name) === '.csv' ? ',' : extOf(f.name) === '.tsv' ? '\t' : null,
        coverage: null,
        hitEntries: 0,
        status: 'idle',
      });
    });

    if (pdfSkipped) {
      // PDF 单独说清楚：不是"忘了支持"，是遮盖后原文已删、根本无法还原
      notice(DZ.unreachableReason
        ? DZ.unreachableReason('pdf')
        : 'PDF 不支持还原（黑框遮盖后原文已删除）。', 'warn');
    } else if (rejected) {
      notice('已跳过 ' + rejected + ' 个不支持还原的文件。' +
        '支持：Word(docx/doc/rtf)、Excel(xlsx)、纯文本/CSV/HTML 等。', 'warn');
    } else {
      clearNotice();
    }

    renderList();
    inspectAll();
    el.btnRestore.disabled = !(state.files.length && state.restorer);
  }

  async function inspectAll() {
    if (!state.restorer) return;
    for (const it of state.files) {
      if (it.coverage !== null) continue;
      try {
        const r = await readText(it.file);
        const ins = DZ.inspectText(r.text, state.restorer);
        it.coverage = ins.coverage;
        it.hitEntries = ins.hitEntries;
        it.total = ins.total;
        it.ambiguousInText = ins.ambiguousCount;
      } catch (e) {
        it.coverage = 0;
        it.error = e.message;
      }
      renderList();
    }
  }

  function covClass(c) {
    if (c === null || c === undefined) return 'mute';
    if (c >= 0.8) return 'ok';
    if (c >= 0.3) return 'warn';
    return 'bad';
  }

  function renderList() {
    el.list.innerHTML = '';
    state.files.forEach(function (it, idx) {
      const li = document.createElement('li');
      li.className = 'rs-item';

      const main = document.createElement('div');
      main.className = 'rs-item-main';
      const nm = document.createElement('div');
      nm.className = 'rs-item-name';
      nm.textContent = it.name;
      const meta = document.createElement('div');
      meta.className = 'rs-item-meta';
      meta.textContent = fmtSize(it.size);
      main.appendChild(nm);
      main.appendChild(meta);

      const side = document.createElement('div');
      side.className = 'rs-item-side';

      if (it.coverage !== null) {
        const pct = Math.round(it.coverage * 100);
        const badge = document.createElement('span');
        badge.className = 'cov ' + covClass(it.coverage);
        badge.textContent = '匹配 ' + pct + '%';
        if (pct === 0) {
          // 0% 多半是传错了文件（例如传了已经还原过的产物、或别的批次），
          // 直接说清楚，避免用户以为功能坏了。
          badge.title = '这个文件里没有可还原的内容。' +
            '如果你上传的是"已还原"的文件，它已经是原文，不需要再还原；' +
            '请上传脱敏后的文件 + 对应的脱敏对应关系表。';
        } else {
          badge.title = '可还原条目命中 ' + it.hitEntries + ' / ' + it.total;
        }
        side.appendChild(badge);
      }

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'mini';
      del.textContent = '移除';
      del.addEventListener('click', function () {
        state.files.splice(idx, 1);
        renderList();
        el.btnRestore.disabled = !(state.files.length && state.restorer);
      });
      side.appendChild(del);

      li.appendChild(main);
      li.appendChild(side);
      el.list.appendChild(li);
    });
  }

  function clearAll() {
    state.files = [];
    state.restorer = null;
    state.mapName = '';
    state.mapEntries = null;
    state.sealedCount = 0;
    state.unlocked = false;
    el.list.innerHTML = '';
    el.mapInfo.hidden = true;
    el.sealUnlock.hidden = true;
    el.sealUnlockPass.value = '';
    el.report.hidden = true;
    el.mapPicker.value = '';
    el.filePicker.value = '';
    el.btnRestore.disabled = true;
    clearNotice();
  }

  el.btnClear.addEventListener('click', clearAll);

  // ------------------------------------------------------------------ 还原

  // ------------------------------------------------------------------ 单文件还原（v4.0）
  /**
   * 直接把一个 XML 部件里 <w:t> / <t> 的文本节点做还原替换。
   *
   * 为什么不用「复用 processText + 假 mapper」的取巧办法（试过，行不通）：
   *   processText 是**脱敏**流程，先跑识别规则再调 mapper.get()。
   *   而还原时要替换的是「单位A」「138****1111」这类**已经脱敏过的**文本，
   *   脱敏规则一条都不会命中它们，get() 根本没机会被调用，还原 0 处。
   *   所以必须跳过识别，直接对文本节点做字符串还原。
   *
   * 实现要点：
   *   - 只替换 <w:t>…</w:t> / <t>…</t> 的内容，不碰标签属性，
   *     否则会破坏 XML 结构、把样式改坏；
   *   - 文本里的 XML 转义（&amp; &lt; 等）先还原成明文再替换，替换后重新转义；
   *   - 换行/制表是 <w:br/>、<w:tab/> 这类独立标签，不在文本节点里，天然不受影响。
   *
   * @returns {number} 还原处数
   */
  function restoreXmlTextNodes(xml, restorer) {
    let hits = 0;
    const out = xml.replace(/(<(?:\w+:)?t\b[^>]*>)([\s\S]*?)(<\/(?:\w+:)?t>)/g,
      function (m, open, inner, close) {
        if (!inner) return m;
        const plain = unescapeXml(inner);
        const r = DZ.restoreText(plain, restorer);
        if (!r.hits) return m;
        hits += r.hits;
        return open + escapeXml2(r.text) + close;
      });
    return { xml: out, hits: hits };
  }

  function unescapeXml(s) {
    return String(s)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(+d); })
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); })
      .replace(/&amp;/g, '&');
  }

  function escapeXml2(s) {
    return String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  /**
   * docx 还原：解压缩 → 逐部件做文本节点还原 → 重新打包。
   * 保留原文件的一切结构（样式、图片、页眉页脚、批注），只改文字。
   */
  async function restoreDocx(buf, restorer) {
    const files = await DZ.unzip(buf);
    const dec = new TextDecoder('utf-8');
    let hits = 0;
    const targets = [];
    files.forEach(function (_data, name) {
      if (/\.xml$/i.test(name) && (/^word\//i.test(name) || /^word\//i.test(name) || /docProps/i.test(name))) {
        targets.push(name);
      }
    });
    // 只处理正文与页眉页脚等 word/ 下的 xml；document.xml 必然在内
    if (targets.indexOf('word/document.xml') < 0 && files.has('word/document.xml')) {
      targets.push('word/document.xml');
    }
    for (const name of targets) {
      const xml = dec.decode(files.get(name));
      const r = restoreXmlTextNodes(xml, restorer);
      if (r.hits) {
        hits += r.hits;
        files.set(name, new TextEncoder().encode(r.xml));
      }
    }
    const entries = [];
    files.forEach(function (data, name) { entries.push({ name: name, data: data }); });
    const bytes = await DZ.createZip(entries);
    return { bytes: bytes, hits: hits };
  }

  /**
   * xlsx 还原：xlsx 里的文字有两处来源，都要处理，漏一处就会「部分还原」。
   *   1) xl/sharedStrings.xml —— 共享字符串表，绝大多数单元格文字在这（<si><t>…</t></si>）
   *   2) 各 sheetX.xml 里的内联字符串（<c t="inlineStr"><is><t>…</t></is></c>）
   * 都靠 restoreXmlTextNodes 统一处理 <t> 节点，公式（<f>）与数值不受影响。
   */
  async function restoreXlsx(buf, restorer) {
    const files = await DZ.unzip(buf);
    const dec = new TextDecoder('utf-8');
    let hits = 0;
    const targets = [];
    files.forEach(function (_d, name) {
      if (/^xl\/sharedStrings\.xml$/i.test(name) ||
          /^xl\/worksheets\/[^/]+\.xml$/i.test(name) ||
          /^xl\/comments/i.test(name)) {
        targets.push(name);
      }
    });
    for (const name of targets) {
      const xml = dec.decode(files.get(name));
      const r = restoreXmlTextNodes(xml, restorer);
      if (r.hits) {
        hits += r.hits;
        files.set(name, new TextEncoder().encode(r.xml));
      }
    }
    const entries = [];
    files.forEach(function (data, name) { entries.push({ name: name, data: data }); });
    const bytes = await DZ.createZip(entries);
    return { bytes: bytes, hits: hits };
  }

  /**
   * 按文件类型分流还原。
   *
   * 纯文本/CSV：decode → restorePlain/restoreDelimited → 编码回去
   * docx      ：解包 → 文本节点替换 → 重打包（结构完全保留）
   * xlsx      ：解包 → sharedStrings + 内联字符串替换 → 重打包
   * doc/rtf/html：按 sniff 判定真实格式抽正文 → 替换 → 转存 docx（与脱敏同口径）
   * PDF        ：明确拒绝（黑框遮盖后原文已删，无锚点可还原）
   *
   * @returns {{name,outName,blob,hits,contextual,encoding,coverage}|{name,error}}
   */
  /**
   * v4.0.x：压缩包成员还原回调（core.restoreZip 用）。
   * - 嵌套 zip：递归还原后再打回去（outName 不变）
   * - 可还原格式：走 restoreOneFile 同一套通道，旧格式产物是 docx 时扩展名跟着改
   * - 其余（图片/PDF/未知）：返回 null，由 core 原样带过
   */
  async function restoreZipMember(name, data, depth) {
    const ext = extOf2(name);
    if (ext === 'zip') {
      // 嵌套：depth 透传，core 按总层数限流（不能传 0，否则每层都从头算，限形同虚设）
      const inner = await DZ.restoreZip(data, restoreZipMember, (depth || 0) + 1);
      return { bytes: inner.bytes, hits: inner.hits, outName: name };
    }
    if (!acceptedFile(name)) return null;
    const r = await restoreOneFile({ name: name, file: new Blob([data]), coverage: 0 });
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const newExt = r.encoding === 'docx' && ext !== 'docx' ? 'docx' : ext;
    return {
      bytes: new Uint8Array(await r.blob.arrayBuffer()),
      hits: r.hits || 0,
      outName: stem + '_已还原.' + newExt,
    };
  }

  async function restoreOneFile(it) {
    const ext = extOf2(it.name);
    const restorer = state.restorer;
    const buf = new Uint8Array(await it.file.arrayBuffer());
    const outBase = baseName(it.name);

    // ---- 0. zip：解包 → 逐成员还原（保持目录结构）→ 重新打包 ----
    if (ext === 'zip') {
      const r = await DZ.restoreZip(buf, restoreZipMember, 0);
      return {
        name: it.name,
        outName: outBase + '_已还原.zip',
        blob: new Blob([r.bytes], { type: 'application/zip' }),
        hits: r.hits,
        contextual: 0,
        encoding: 'zip',
        coverage: it.coverage,
        note: r.hits ? '' : '压缩包里没找到映射表中的脱敏值',
        members: r.members,
        skippedMembers: r.skipped,
      };
    }

    // ---- 1. docx：真容器，原位改文字 ----
    if (ext === 'docx') {
      const r = await restoreDocx(buf, restorer);
      return {
        name: it.name,
        outName: outBase + '_已还原.docx',
        blob: new Blob([r.bytes], {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        }),
        hits: r.hits,
        contextual: 0,
        encoding: 'docx',
        coverage: it.coverage,
        note: r.hits ? '' : '文件里没找到映射表中的脱敏值',
      };
    }

    // ---- 2. xlsx：改 sharedStrings 与内联字符串 ----
    if (ext === 'xlsx') {
      const r = await restoreXlsx(buf, restorer);
      return {
        name: it.name,
        outName: outBase + '_已还原.xlsx',
        blob: new Blob([r.bytes], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
        hits: r.hits,
        contextual: 0,
        encoding: 'xlsx',
        coverage: it.coverage,
        note: r.hits ? '' : '文件里没找到映射表中的脱敏值',
      };
    }

    // ---- 3. doc / wps / rtf / html：抽正文后替换，产物转存 docx ----
    // 与脱敏侧同口径：这些格式原位改写风险太高（二进制/富文本），
    // 脱敏时也是抽正文转 docx，还原必须保持一致，否则用户拿到两种格式。
    // 注意：.doc 家族在真实环境里经常是"伪装的"（ZIP/HTML/RTF），
    // 所以先用 sniff 判定真实格式，再决定用哪条抽取通道。
    if (ext === 'doc' || ext === 'wps' || ext === 'wpt' || ext === 'rtf' || ext === 'html' || ext === 'htm') {
      let paras = [];
      let how = ext;
      const real = DZ.detectFormat ? DZ.detectFormat(buf) : null;

      if (real === 'html' || ext === 'html' || ext === 'htm') {
        paras = String(DZ.htmlToText(buf)).split(/\r?\n/);
        how = 'html';
      } else if (real === 'rtf' || ext === 'rtf') {
        paras = String(DZ.rtfToText(buf)).split(/\r?\n/);
        how = 'rtf';
      } else if (real === 'docx' || real === 'zip') {
        // 扩展名写 .doc 实际是 docx：直接走 docx 还原
        const fake0 = DZ.makeRestoreMapper(restorer);
        const res0 = await DZ.processDocx(buf, fake0);
        return {
          name: it.name,
          outName: outBase + '_已还原.docx',
          blob: new Blob([res0.bytes], {
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          }),
          hits: fake0.stat.hits,
          contextual: fake0.stat.contextual,
          encoding: 'docx(伪装)',
          coverage: it.coverage,
          note: '该文件扩展名是 .' + ext + '，实际是 docx 格式，已按 docx 还原',
        };
      } else {
        // 真正的 Word 97-2003 复合文档
        const doc = await DZ.docText(buf);
        paras = doc.paragraphs || (doc.text ? doc.text.split(/\r?\n/) : []);
        how = 'doc';
      }

      const fake = DZ.makeRestoreMapper(restorer);
      const outParas = paras.map(function (p) { return fake.get('', p); });
      const bytes = await DZ.buildDocx(outParas);
      return {
        name: it.name,
        outName: outBase + '_已还原.docx',
        blob: new Blob([bytes], {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        }),
        hits: fake.stat.hits,
        contextual: fake.stat.contextual,
        encoding: how,
        coverage: it.coverage,
        note: '原文件为 ' + ext.toUpperCase() + '，已转存为 .docx（与脱敏产物格式一致）',
      };
    }

    // ---- 4. 纯文本 / CSV ----
    const r = await readText(it.file);
    const out = it.delim
      ? DZ.restoreDelimited(r.text, restorer, it.delim)
      : DZ.restorePlain(r.text, restorer);
    const type = it.delim ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8';
    return {
      name: it.name,
      outName: outBase + '_已还原' + dieExt(it.name),
      blob: new Blob([out.text], { type: type }),
      hits: out.hits,
      contextual: out.contextual || 0,
      encoding: r.encoding,
      coverage: it.coverage,
    };
  }

  el.btnRestore.addEventListener('click', async function () {
    if (state.busy || !state.restorer || !state.files.length) return;
    state.busy = true;
    el.btnRestore.disabled = true;
    el.btnRestore.textContent = '处理中…';
    clearNotice();

    const results = [];
    for (const it of state.files) {
      try {
        const r = await restoreOneFile(it);
        results.push(r);
      } catch (e) {
        results.push({ name: it.name, error: e.message });
      }
    }

    state.busy = false;
    el.btnRestore.textContent = '开始还原';
    el.btnRestore.disabled = false;

    renderReport(results);
  });

  function renderReport(results) {
    const okList = results.filter(function (r) { return !r.error; });
    const badList = results.filter(function (r) { return r.error; });
    const totalHits = okList.reduce(function (a, r) { return a + r.hits; }, 0);
    const totalCtx = okList.reduce(function (a, r) { return a + r.contextual; }, 0);

    el.report.hidden = false;
    el.reportHint.textContent = totalHits
      ? '共还原 ' + totalHits + ' 处'
      : '未发生替换：文件里没有找到对应关系表中的脱敏值。' +
        '常见原因：① 传的是已经还原过的文件；② 映射表与文件不是同一批；③ 传错了文件。';

    el.stats.innerHTML = '';
    addStat('处理文件', okList.length + (badList.length ? '（失败 ' + badList.length + '）' : ''));
    addStat('还原处数', totalHits);
    addStat('按上下文推断', totalCtx);
    addStat('可还原条目', state.restorer.unique.length);

    el.detail.innerHTML = '';
    results.forEach(function (r) {
      const row = document.createElement('div');
      row.className = 'rs-row' + (r.error ? ' bad' : '');

      const left = document.createElement('div');
      left.className = 'rs-row-main';
      const t = document.createElement('div');
      t.className = 'rs-row-name';
      t.textContent = r.name;
      const m = document.createElement('div');
      m.className = 'rs-row-meta';
      if (r.error) {
        m.textContent = '失败：' + r.error;
      } else {
        m.textContent = '还原 ' + r.hits + ' 处' +
          (r.contextual ? '（其中 ' + r.contextual + ' 处按上下文判断）' : '') +
          ' · 编码 ' + r.encoding +
          (r.members != null ? ' · 压缩包 ' + r.members + ' 个成员' + (r.skippedMembers ? '（' + r.skippedMembers + ' 个未处理：图片/PDF/不支持格式）' : '') : '');
      }
      left.appendChild(t);
      left.appendChild(m);

      const right = document.createElement('div');
      right.className = 'rs-row-side';

      if (!r.error) {
        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'mini';
        dl.textContent = '下载';
        dl.addEventListener('click', function () { saveBlob(r.blob, r.outName); });
        right.appendChild(dl);
      }

      row.appendChild(left);
      row.appendChild(right);
      el.detail.appendChild(row);
    });

    // 歧义与不可还原项，集中提示一次
    const bits = [];
    if (state.restorer.ambiguous.length) {
      bits.push(state.restorer.ambiguous.length + ' 个脱敏值对应多个原文（掩码碰撞），未作替换');
    }
    if (state.restorer.skipped.length) {
      // 直接点名是哪些字段，别让用户对着「密钥/影像或无原文」猜
      const byType = {};
      state.restorer.skipped.forEach(function (s) {
        const t = (s.entry && s.entry.type) || '其他';
        byType[t] = (byType[t] || 0) + 1;
      });
      bits.push(state.restorer.skipped.length + ' 条未还原（' +
        Object.keys(byType).map(function (t) { return t + ' ' + byType[t] + ' 条'; }).join('、') + '）');

      if (byType['密钥/口令'] && state.sealedCount && !state.unlocked) {
        bits.push('密钥/口令需要在上方输入封存口令解锁后才能还原');
      }
      if (byType['影像/生物识别']) {
        bits.push('影像/生物识别按策略不保留内容，永久无法还原');
      }
    }
    if (bits.length) {
      const tail = (state.sealedCount && !state.unlocked)
        ? '。'
        : '。如需这些值，请查阅原始映射表。';
      el.warn.textContent = bits.join('；') + tail;
      el.warn.hidden = false;
    } else {
      el.warn.hidden = true;
    }

    // v4.0.x：多个结果 → 提供「全部打包下载」
    state.lastResults = okList;
    if (el.btnPackAll) el.btnPackAll.hidden = okList.length < 2;

    el.report.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // v4.0.x：全部打包下载。按原文件名（outName）打成一个 zip。
  if (el.btnPackAll) el.btnPackAll.addEventListener('click', async function () {
    const list = state.lastResults || [];
    if (!list.length || state.busy) return;
    state.busy = true;
    const old = el.btnPackAll.textContent;
    el.btnPackAll.textContent = '打包中…';
    try {
      const entries = [];
      const seen = Object.create(null);
      for (const r of list) {
        let nm = r.outName || (r.name + '_已还原');
        // 同名冲突：加序号
        if (seen[nm]) { seen[nm] += 1; const d = nm.lastIndexOf('.'); nm = (d > 0 ? nm.slice(0, d) : nm) + '(' + seen[nm] + ')' + (d > 0 ? nm.slice(d) : ''); }
        else seen[nm] = 1;
        entries.push({ name: nm, data: new Uint8Array(await r.blob.arrayBuffer()) });
      }
      const bytes = await DZ.createZip(entries);
      saveBlob(new Blob([bytes], { type: 'application/zip' }), '还原结果_' + new Date().toISOString().slice(0, 10) + '.zip');
    } catch (e) {
      notice('打包失败：' + (e && e.message ? e.message : e), 'bad');
    } finally {
      el.btnPackAll.textContent = old;
      state.busy = false;
    }
  });

  function addStat(label, value) {
    const d = document.createElement('div');
    d.className = 'stat';
    const k = document.createElement('div');
    k.className = 'k';
    k.textContent = label;
    const v = document.createElement('div');
    v.className = 'v';
    v.textContent = value === undefined ? '' : String(value);
    d.appendChild(k);
    d.appendChild(v);
    el.stats.appendChild(d);
  }

  // ------------------------------------------------------------------ 初始

  el.btnRestore.disabled = true;
})();
