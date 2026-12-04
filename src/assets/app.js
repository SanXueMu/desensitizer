/**
 * app.js —— 界面交互层（v3.0）
 *
 * v3.0 把原来的"一键脱敏"拆成三步：
 *   ① 选择文件 → ② 确认字段（可勾选/取消、删除、新增、改内置规则） → ③ 脱敏下载
 *
 * 这里只负责 DOM、队列、字段确认面板、进度与下载；
 * 识别逻辑在 core/profile.js，执行逻辑在 core/pipeline.js，均可脱离页面单独测试。
 */
(function () {
  'use strict';

  const DZ = window.DZ;
  const $ = function (id) { return document.getElementById(id); };

  const NO_MASK = DZ.NO_MASK || '不脱敏';
  const GENERIC = DZ.GENERIC || '通用规则';
  const RULE_CHOICES = DZ.RULE_CHOICES || [];

  /** 大文本抽样识别的字节数（只读前 2 MB 看形态，不影响后续整份处理） */
  const TEXT_PROBE_BYTES = 2 * 1024 * 1024;

  const KIND_NAME = {
    xlsx: 'Excel 工作簿',
    table: 'CSV / TSV 表格',
    text: '纯文本',
    docx: 'Word 文档',
    doc: 'Word / WPS 文档（旧版格式，将转存为 .docx）',
    rtf: 'RTF 富文本（将转存为 .docx）',
    pdf: 'PDF 文档（文字版，原位脱敏）',
    html: '网页 / 网页格式文档（将转存为 .docx）',
  };

  /** 字段清单按"信息类型"成行的文件：文本 + Word */
  function isTextKind(kind) {
    return DZ.isTextKind ? DZ.isTextKind(kind) : kind === 'text';
  }

  const el = {
    drop: $('drop'), picker: $('picker'), dirpicker: $('dirpicker'),
    btnDir: $('btnDir'), btnSample: $('btnSample'),
    nameMode: $('nameMode'), saltField: $('saltField'), salt: $('salt'),
    geoMode: $('geoMode'), encoding: $('encoding'), seqMode: $('seqMode'),
    sealSecret: $('sealSecret'), sealPass: $('sealPass'),
    sealPassField: $('sealPassField'), sealWarn: $('sealWarn'),
    inheritFile: $('inheritFile'), inheritInfo: $('inheritInfo'), inheritClear: $('inheritClear'),
    btnRun: $('btnRun'), btnClear: $('btnClear'),
    subtabs: $('subtabs'),
    subCntFiles: $('subCntFiles'), subCntFields: $('subCntFields'), subCntResult: $('subCntResult'),
    globalbar: $('globalbar'), globalfill: $('globalfill'), globaltext: $('globaltext'),
    notice: $('notice'), capWarn: $('capWarn'),
    panel: $('panel'), count: $('count'), queueHint: $('queueHint'), list: $('list'),
    configPanel: $('configPanel'), cfgBody: $('cfgBody'), cfgCount: $('cfgCount'),
    cfgHint: $('cfgHint'), btnApply: $('btnApply'), btnResetCfg: $('btnResetCfg'),
    btnExportCfg: $('btnExportCfg'), fieldsEmpty: $('fieldsEmpty'),
    summary: $('summary'), verdict: $('verdict'), verdictBadge: $('verdictBadge'),
    verdictTitle: $('verdictTitle'), verdictDesc: $('verdictDesc'),
    stats: $('stats'), chips: $('chips'), catsBody: $('catsBody'),
    resultEmpty: $('resultEmpty'), resultHint: $('resultHint'),
    dlList: $('dlList'), dlAll: $('dlAll'), dlHint: $('dlHint'),
    btnDlSelected: $('btnDlSelected'), btnZip: $('btnZip'),
    btnMap: $('btnMap'), btnAudit: $('btnAudit'), btnAuditCsv: $('btnAuditCsv'), btnRuleCsv: $('btnRuleCsv'),
    catGrid: $('catGrid'),
    rulesBody: document.querySelector('#rulesTable tbody'),
    quickIn: $('quickIn'), quickOut: $('quickOut'), quickHint: $('quickHint'),
    btnQuickPreview: $('btnQuickPreview'), btnQuickSample: $('btnQuickSample'),
  };

  const state = {
    items: [],
    seq: 0,
    running: false,
    mapper: null,
    skippedOwn: 0,
    phase: 'pick',      // pick | confirm | run
    // v4.0.x：沿用历史映射。inherit = { name, entries, meta }，执行时注入 mapper
    inherit: null,
  };

  const VERDICT_UI = {
    BLOCK: {
      cls: 'v-block', badge: 'BLOCK', title: '禁止上传',
      desc: '命中法定密级标识（国家秘密）或最高敏感类别。国家秘密严禁使用AI处理，须按保密规定线下处置。',
    },
    MASKED: {
      cls: 'v-masked', badge: 'MASKED', title: '脱敏后方可上传',
      desc: '命中高风险红线条目。请使用本页产出的脱敏件；映射表与审计报告不得随文件一同外发。',
    },
    SUGGEST: {
      cls: 'v-suggest', badge: 'SUGGEST', title: '建议脱敏后上传',
      desc: '仅命中中风险类别（联系方式、行踪等）。建议使用脱敏件，避免不必要的精度损失争议。',
    },
    CLEAN: {
      cls: 'v-clean', badge: 'CLEAN', title: '未发现红线信息',
      desc: '12 类红线均未命中，可原样使用；对业务文本仍建议人工复核一遍。',
    },
  };

  // ------------------------------------------------------------------ 工具
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function extLabel(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? 'FILE' : name.slice(i + 1).slice(0, 4).toUpperCase();
  }

  function stamp() {
    const d = new Date();
    const p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
  }

  function nowText() {
    const d = new Date();
    const p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  /**
   * 保存文件（v4.0：下载前弹确认框，让用户看清文件名并可选位置提示）。
   *
   * 背景：桌面版（Tauri 用 WKWebView / WebView2）**不支持** showSaveFilePicker
   * ——那是 Chromium 独有 API。而浏览器安全模型不允许网页指定保存路径，
   * 所以「弹系统另存为对话框」在纯前端做不到（要加 Rust 依赖，用户明确不采用）。
   *
   * 本实现的折中：
   *   1) 浏览器支持 showSaveFilePicker 时（Chrome/Edge），直接弹系统对话框，真正选目录；
   *   2) 不支持时（Tauri 桌面版、Safari 等）弹一个自建确认框：
   *      - 显示文件名，**允许改名**（避免下到一堆同名文件互相覆盖）；
   *      - 明确告知会存到系统默认下载目录，并给出查看方法；
   *      - 用户点「保存」才真正下载，点「取消」什么都不做。
   *   这样至少不会"悄悄往下载文件夹丢"，用户有知情权和决定权。
   *
   * @returns {Promise<boolean>} true=已保存，false=用户取消
   */
  async function saveBlob(blob, filename) {
    // 路径 1：Chromium 系浏览器，真·另存为对话框
    if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [guessPickerType(filename)],
        });
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        return true;
      } catch (e) {
        if (e && (e.name === 'AbortError' || e.code === 20)) return false;
        console.warn('[保存] 另存为对话框不可用，改为确认后下载：', e && e.message);
      }
    }

    // 路径 2：自建确认框（桌面版走这里）
    const picked = await askSaveName(filename);
    if (!picked) return false;
    return deliverBlob(blob, picked);
  }

  /** 传统的"直接交给浏览器下载"——只能在用户点过按钮的用户手势里调用 */
  function deliverBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    return true;
  }

  /**
   * 保存确认框：显示文件名（可改），说明将保存到下载目录。
   * @returns {Promise<string|null>} 用户确认后的文件名；取消返回 null
   */
  function askSaveName(filename) {
    return new Promise(function (resolve) {
      const old = document.getElementById('saveOverlay');
      if (old) old.remove();

      const ov = document.createElement('div');
      ov.id = 'saveOverlay';
      ov.className = 'block-overlay save-overlay';

      const card = document.createElement('div');
      card.className = 'block-card save-card';

      const h = document.createElement('h2');
      h.className = 'block-title save-title';
      h.textContent = '保存文件';

      const tip = document.createElement('p');
      tip.className = 'save-tip';
      tip.textContent = '已生成以下文件。确认文件名后点「保存」，文件将保存到浏览器的默认下载目录。';

      const row = document.createElement('div');
      row.className = 'save-row';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'save-name';
      inp.value = filename;
      inp.setAttribute('aria-label', '文件名');
      row.appendChild(inp);

      // v4.0：每次下载都**醒目提示**具体保存位置。
      // 原来只是一行小灰字，用户容易忽略，事后找不到文件。
      // 浏览器/桌面版拿不到绝对路径（安全限制），但可以给出确定的、可操作的答案。
      const where = document.createElement('div');
      where.className = 'save-where';
      const wIcon = document.createElement('span');
      wIcon.className = 'save-where-icon';
      wIcon.textContent = '📁';
      const wBody = document.createElement('div');
      wBody.className = 'save-where-body';
      const wTitle = document.createElement('div');
      wTitle.className = 'save-where-title';
      wTitle.textContent = '文件将保存到「下载」文件夹';
      const wPath = document.createElement('div');
      wPath.className = 'save-where-path';
      wPath.textContent = '下载 / ' + (inp.value || filename);
      const wHow = document.createElement('div');
      wHow.className = 'save-where-how';
      wHow.textContent = '想存到别的位置：保存后在文件上右键选「另存为…」，' +
        '或在浏览器设置里开启「下载前询问每个文件的保存位置」。';
      wBody.appendChild(wTitle);
      wBody.appendChild(wPath);
      wBody.appendChild(wHow);
      where.appendChild(wIcon);
      where.appendChild(wBody);

      // 文件名改写时同步更新路径提示，避免用户改了名却看着旧路径
      inp.addEventListener('input', function () {
        wPath.textContent = '下载 / ' + (inp.value || filename);
      });

      const acts = document.createElement('div');
      acts.className = 'save-acts';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'save-cancel';
      cancel.textContent = '取消';
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'save-ok';
      ok.textContent = '保存';

      function close(val) {
        document.removeEventListener('keydown', onKey);
        ov.remove();
        resolve(val);
      }
      function onKey(ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); close(null); }
        else if (ev.key === 'Enter') { ev.preventDefault(); submit(); }
      }
      function submit() {
        let v = inp.value.trim();
        if (!v) { inp.focus(); return; }
        // 文件名里不能有路径分隔符和 Windows 保留字符
        v = v.replace(/[\\/:*?"<>|]/g, '_');
        close(v);
      }

      cancel.addEventListener('click', function () { close(null); });
      ok.addEventListener('click', submit);
      ov.addEventListener('click', function (ev) { if (ev.target === ov) close(null); });
      document.addEventListener('keydown', onKey);

      acts.appendChild(cancel);
      acts.appendChild(ok);
      card.appendChild(h);
      card.appendChild(tip);
      card.appendChild(row);
      card.appendChild(where);
      card.appendChild(acts);
      ov.appendChild(card);
      document.body.appendChild(ov);

      // 选中主文件名（不含扩展名），方便直接改名
      inp.focus();
      if (typeof inp.setSelectionRange === 'function') {
        const dot = filename.lastIndexOf('.');
        try { inp.setSelectionRange(0, dot > 0 ? dot : filename.length); } catch (e) { /* 忽略 */ }
      }
    });
  }

  /** 按扩展名给出 showSaveFilePicker 需要的类型描述（用于对话框的文件类型下拉） */
  function guessPickerType(filename) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(filename || ''));
    const ext = m ? m[1].toLowerCase() : '';
    const MAP = {
      csv: ['text/csv', 'CSV 表格'],
      html: ['text/html', 'HTML 报告'],
      zip: ['application/zip', 'ZIP 压缩包'],
      json: ['application/json', 'JSON 文件'],
      docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'Word 文档'],
      xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Excel 表格'],
      pdf: ['application/pdf', 'PDF 文件'],
      txt: ['text/plain', '文本文件'],
    };
    const hit = MAP[ext];
    if (hit) return { description: hit[1], accept: { [hit[0]]: ['.' + ext] } };
    return { description: '文件', accept: {} };
  }

  function csvBlob(text) {
    return new Blob(['\uFEFF' + text], { type: 'text/csv;charset=utf-8' });
  }

  function showNotice(text, level) {
    el.notice.textContent = text;
    el.notice.className = 'notice' + (level ? ' ' + level : '');
    el.notice.hidden = false;
  }

  // v3.4：国家秘密硬阻断弹窗（全屏遮罩，只有「我已知晓」一个按钮，无任何继续通道）
  function showBlockModal(fileName, detail) {
    let ov = document.getElementById('blockOverlay');
    if (ov) ov.remove();
    ov = document.createElement('div');
    ov.id = 'blockOverlay';
    ov.className = 'block-overlay';

    const card = document.createElement('div');
    card.className = 'block-card';

    const icon = document.createElement('div');
    icon.className = 'block-icon';
    icon.textContent = '⛔';

    const h = document.createElement('h2');
    h.className = 'block-title';
    h.textContent = '禁止使用AI处理【国家秘密】内容';

    const file = document.createElement('p');
    file.className = 'block-file';
    file.textContent = '文件：' + fileName;

    const msg = document.createElement('p');
    msg.className = 'block-msg';
    msg.textContent = detail || '该文件命中法定密级标识（国家秘密），已按《保守国家秘密法》阻断处理，不出具任何脱敏件。';

    const tip = document.createElement('p');
    tip.className = 'block-tip';
    tip.textContent = '请立即停止操作，将文件移出本工具，并按单位保密规定在线下处置。';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'block-btn';
    btn.textContent = '我已知晓';
    btn.addEventListener('click', function () { ov.remove(); });

    card.appendChild(icon);
    card.appendChild(h);
    card.appendChild(file);
    card.appendChild(msg);
    card.appendChild(tip);
    card.appendChild(btn);
    ov.appendChild(card);
    document.body.appendChild(ov);
    btn.focus();
  }

  /**
   * askText —— 自建文本输入弹层，替代 window.prompt
   *
   * 为什么不用 prompt：Tauri 的 WKWebView / WebView2 默认**不实现** window.prompt，
   * 调用后静默返回 null，界面上表现为「点了按钮没反应」。alert 同理。
   * 所以凡是要用户输入的地方，一律走这个自建弹层。
   *
   * @param {{title:string, label?:string, value?:string, hint?:string,
   *          okText?:string, cancelText?:string,
   *          resetText?:string, resetValue?:string}} opt
   *   resetText 给了就显示「恢复为原值」按钮（返回 resetValue，默认空串）
   * @returns {Promise<string|null>} 确认返回输入值（已 trim），取消返回 null
   *   注意：重置返回 resetValue（可能是空串 ''），与「取消」的 null 必须区分开，
   *   否则「撤销修改」和「什么都不做」会被混为一谈。
   */
  function askText(opt) {
    return new Promise(function (resolve) {
      const prev = document.getElementById('askOverlay');
      if (prev) prev.remove();

      const ov = document.createElement('div');
      ov.id = 'askOverlay';
      ov.className = 'block-overlay';

      const card = document.createElement('div');
      card.className = 'ask-card';

      const h = document.createElement('h2');
      h.className = 'ask-title';
      h.textContent = opt.title || '请输入';
      card.appendChild(h);

      if (opt.label) {
        const lb = document.createElement('p');
        lb.className = 'ask-label';
        lb.textContent = opt.label;
        card.appendChild(lb);
      }

      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'ask-input';
      inp.value = opt.value == null ? '' : String(opt.value);
      card.appendChild(inp);

      if (opt.hint) {
        const ht = document.createElement('p');
        ht.className = 'ask-hint';
        ht.textContent = opt.hint;
        card.appendChild(ht);
      }

      const acts = document.createElement('div');
      acts.className = 'ask-acts';

      // 恢复为原值：**始终显示**，没改过时灰色不可点，改过之后立即可用。
      // 为什么不做成"改过才出现"：用户看不到入口就以为没有这个功能，
      // 只能手动拼回原文或重新识别（后者会丢掉其它已改的设置）。
      if (opt.resetText !== undefined) {
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'ask-btn ask-btn-reset';
        reset.textContent = opt.resetText;
        // 可点条件 = 「这个值当前处于已修改状态」或「本次输入框里刚改动」。
        // 只看输入框改动是不够的：打开弹窗时输入框里放的就是已改的值，
        // 相对它本身没有变化，但用户恰恰需要在这里撤销。
        const typedBase = String(opt.value == null ? '' : opt.value).trim();
        const already = !!opt.resetActive;
        const syncReset = function () {
          const dirty = already || inp.value.trim() !== typedBase;
          reset.disabled = !dirty;
          reset.title = dirty
            ? '撤销修改，恢复为自动识别的原值'
            : '当前值未改动，无需恢复';
        };
        // 输入框一改就立刻变可用，清空回原值又立刻变灰
        inp.addEventListener('input', syncReset);
        reset.addEventListener('click', function () {
          if (reset.disabled) return;
          close(opt.resetValue == null ? '' : opt.resetValue);
        });
        acts.appendChild(reset);
        // 首次渲染时同步一次状态
        syncReset();
      }

      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'ask-btn ask-btn-ghost';
      cancel.textContent = opt.cancelText || '取消';

      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'ask-btn ask-btn-primary';
      ok.textContent = opt.okText || '确定';

      function close(val) {
        document.removeEventListener('keydown', onKey);
        ov.remove();
        resolve(val);
      }
      function doOk() { close(inp.value.trim()); }
      function doCancel() { close(null); }

      cancel.addEventListener('click', doCancel);
      ok.addEventListener('click', doOk);
      // 点遮罩空白处取消（点卡片内部不触发）
      ov.addEventListener('mousedown', function (e) { if (e.target === ov) doCancel(); });

      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); doCancel(); }
        else if (e.key === 'Enter') { e.preventDefault(); doOk(); }
      }
      document.addEventListener('keydown', onKey);

      acts.appendChild(cancel);
      acts.appendChild(ok);
      card.appendChild(acts);

      ov.appendChild(card);
      document.body.appendChild(ov);
      inp.focus();
      inp.select();
    });
  }

  /**
   * toastErr —— 轻量错误提示（替代 alert）
   *
   * alert 在 Tauri 的 WKWebView / WebView2 里同样不可用（静默丢弃），
   * 所以错误提示走自绘 toast，5 秒后自动消失，可点关闭。
   */
  function toastErr(msg) {
    const t = document.createElement('div');
    t.className = 'toast-err';
    const txt = document.createElement('span');
    txt.className = 'toast-txt';
    txt.textContent = String(msg == null ? '操作失败' : msg);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'toast-x';
    x.textContent = '×';
    x.addEventListener('click', function () { t.remove(); });
    t.appendChild(txt);
    t.appendChild(x);
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 5000);
  }

  // ------------------------------------------------------------------ 工作区子标签
  // v3.6：原先一条长页面拆成 文件 / 字段确认 / 结果 / 规则说明 四个子标签，
  // 每一步只看当前需要的内容，不用来回滚动。setStep 保留原语义（1/2/3），
  // 内部映射到子标签；"规则说明"是独立入口，不参与步骤流转。
  const SUB_OF_STEP = { 1: 'files', 2: 'fields', 3: 'result' };
  let curSub = 'files';

  function showSub(name) {
    curSub = name;
    ['files', 'fields', 'result', 'rules'].forEach(function (k) {
      const pane = $('sub' + k.charAt(0).toUpperCase() + k.slice(1));
      if (pane) pane.hidden = k !== name;
    });
    Array.prototype.forEach.call(el.subtabs.children, function (b) {
      const on = b.dataset.sub === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function setStep(n) {
    showSub(SUB_OF_STEP[n] || 'files');
  }

  function markSubDone(name, done) {
    Array.prototype.forEach.call(el.subtabs.children, function (b) {
      if (b.dataset.sub === name) b.classList.toggle('done', !!done);
    });
  }

  el.subtabs.addEventListener('click', function (ev) {
    const btn = ev.target.closest('.subtab');
    if (btn) showSub(btn.dataset.sub);
  });

  function refreshSubTabs() {
    const files = state.items.length;
    el.subCntFiles.textContent = String(files);
    el.subCntFiles.hidden = files === 0;
    const fields = state.items.filter(function (it) { return !!it.profile; }).length;
    el.subCntFields.textContent = String(fields);
    el.subCntFields.hidden = fields === 0;
    const done = state.items.filter(function (it) { return it.status === 'done' && it.result; }).length;
    el.subCntResult.textContent = String(done);
    el.subCntResult.hidden = done === 0;
    markSubDone('files', files > 0 && !state.running);
    markSubDone('fields', fields > 0 && !state.running);
    markSubDone('result', done > 0 && !state.running);
    el.fieldsEmpty.hidden = fields > 0;
    el.resultEmpty.hidden = done > 0 || state.running;
  }

  // ------------------------------------------------------------------ 队列渲染
  function renderItem(it) {
    const li = document.createElement('li');
    li.className = 'item';

    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.textContent = extLabel(it.file.name);

    const meta = document.createElement('div');
    meta.className = 'meta';

    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = it.file.name;
    name.title = it.label;
    const size = document.createElement('span');
    size.className = 'size';
    size.textContent = fmtSize(it.file.size);
    name.appendChild(size);

    const msg = document.createElement('div');
    msg.className = 'msg';
    msg.textContent = '等待识别';

    const pbar = document.createElement('div');
    pbar.className = 'pbar';
    const fill = document.createElement('i');
    pbar.appendChild(fill);

    meta.appendChild(name);
    meta.appendChild(msg);
    meta.appendChild(pbar);

    const right = document.createElement('div');
    right.className = 'right';
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = '等待';
    right.appendChild(badge);

    li.appendChild(tag);
    li.appendChild(meta);
    li.appendChild(right);

    it.el = li;
    it._meta = meta;
    it._msg = msg;
    it._fill = fill;
    it._badge = badge;
    it._note = null;
    it._pct = -1;
    return li;
  }

  const BADGE_TEXT = {
    pending: '等待', running: '处理中', done: '完成',
    error: '失败', blocked: '已阻断', skipped: '跳过',
  };

  function setState(it, status, opt) {
    opt = opt || {};
    it.status = status;
    it.el.className = 'item ' + (status === 'pending' ? '' : status);
    it._badge.textContent = opt.badge || BADGE_TEXT[status] || status;

    if (opt.msg != null) it._msg.textContent = opt.msg;
    if (opt.pct != null) {
      it._pct = Math.round(opt.pct * 100);
      it._fill.style.width = it._pct + '%';
      if (status === 'running' && !opt.badge) it._badge.textContent = it._pct + '%';
    }
    if (opt.note) {
      if (!it._note) {
        it._note = document.createElement('div');
        it._note.className = 'note';
        it._meta.appendChild(it._note);
      }
      it._note.textContent = opt.note;
    } else if (it._note) {
      it._note.remove();
      it._note = null;
    }
    refreshChrome();
  }

  function setProgress(it, ratio, label) {
    if (it.status !== 'running') return;
    const pct = Math.max(0, Math.min(100, Math.round((ratio || 0) * 100)));
    if (pct !== it._pct) {
      it._pct = pct;
      it._fill.style.width = pct + '%';
      it._badge.textContent = pct + '%';
    }
    if (label) {
      const t = '处理中 · ' + label;
      if (it._msg.textContent !== t) it._msg.textContent = t;
    }
  }

  function activeItems() {
    return state.items.filter(function (it) { return it.status !== 'skipped'; });
  }

  function refreshChrome() {
    const n = state.items.length;
    el.count.textContent = String(n);
    el.panel.hidden = n === 0;

    const todo = activeItems();
    const hasProfile = state.items.some(function (it) { return !!it.profile; });

    el.btnRun.disabled = state.running || todo.length === 0;
    el.btnClear.disabled = state.running || n === 0;

    if (state.running) el.btnRun.textContent = state.phase === 'run' ? '处理中…' : '识别中…';
    else el.btnRun.textContent = hasProfile ? '重新识别字段' : '识别字段';

    const parts = [];
    if (state.skippedOwn) parts.push('跳过 ' + state.skippedOwn + ' 个本工具产物');
    const blocked = state.items.filter(function (it) { return it.status === 'blocked'; }).length;
    if (blocked) parts.push('阻断 ' + blocked + ' 个');
    const done = state.items.filter(function (it) { return it.status === 'done'; }).length;
    if (done) parts.push('已脱敏 ' + done + ' 个');
    el.queueHint.textContent = parts.join(' · ');
    refreshSubTabs();
  }

  // ------------------------------------------------------------------ 入队
  // 操作系统自带的元数据文件，不算用户内容，静默不入队
  const OS_JUNK = { '.DS_Store': 1, 'Thumbs.db': 1, 'desktop.ini': 1 };

  function addFiles(list) {
    const files = Array.prototype.slice.call(list || []);
    let added = 0;
    let skipped = 0;

    for (const f of files) {
      if (OS_JUNK[f.name]) continue;
      const dup = state.items.some(function (it) {
        return it.file.name === f.name && it.file.size === f.size &&
          it.file.lastModified === f.lastModified;
      });
      if (dup) continue;

      const label = f.webkitRelativePath || f.name;
      const reason = DZ.skipReason(f.name);
      const it = {
        id: ++state.seq,
        file: f,
        label: label,
        status: reason ? 'skipped' : 'pending',
        result: null,
        skipReason: reason,
        profile: null,
        analyzeError: null,
        plan: null,
        sampled: false,
      };
      state.items.push(it);
      el.list.appendChild(renderItem(it));
      if (reason) {
        skipped += 1;
        setState(it, 'skipped', { msg: '跳过 · ' + reason + '（避免二次脱敏）', pct: 1 });
      } else {
        added += 1;
      }
    }

    state.skippedOwn += skipped;
    if (skipped) {
      showNotice('已跳过 ' + skipped + ' 个本工具产物（文件名含 “' +
        DZ.SKIP_MARKS.join('”“') + '”），不会重复脱敏。' +
        (added ? '' : '如需处理这些文件，请把文件名改掉后重新拖入。'));
    }
    if (added) {
      el.summary.hidden = true;
      el.globalbar.hidden = true;
      if (state.phase === 'pick') setStep(1);
    }
    refreshChrome();
    return added;
  }

  function clearAll() {
    state.items = [];
    state.mapper = null;
    state.skippedOwn = 0;
    state.phase = 'pick';
    state.sealedCount = 0;
    state.sealError = '';
    el.list.innerHTML = '';
    el.cfgBody.innerHTML = '';
    el.configPanel.hidden = true;
    el.summary.hidden = true;
    el.globalbar.hidden = true;
    el.notice.hidden = true;
    el.dlList.innerHTML = '';
    setStep(1);
    refreshChrome();
  }

  // ------------------------------------------------------------------ 拖拽 / 选择
  // 返回 { files: File[], failed: number }。
  // 三级阶梯（逐项依次尝试）：①新句柄接口 getAsFileSystemHandle（Chrome/Edge 86+，
  // 对从访达拖入的文件夹也有效）；②旧条目接口 webkitGetAsEntry（Safari 及老浏览器）；
  // ③原始 File 兜底——但【已知是文件夹】的条目读不出来时绝不把文件夹当文件入队，
  // 只计 failed，避免出现「把 01-文本 文件夹本身当成一个文件排队」的怪象。
  // 任何单个文件/目录读不出来都只计 failed，不中断整批。
  async function collectEntries(dt) {
    const out = [];
    let failed = 0;
    const plainFiles = Array.prototype.slice.call(dt.files || []);

    // —— 同步捕获阶段：DataTransferItem 的方法只在拖拽事件处理期间有效，
    //    一旦经过 await 就不能再调用，所以先在这里全部拿到手。
    const caps = []; // 每项 { handleP: Promise|null, legacy: entry|null, raw: File|null, isDir: bool }
    const items = dt.items ? Array.prototype.slice.call(dt.items) : [];
    for (const it of items) {
      if (!it || it.kind !== 'file') continue;
      let handleP = null, legacy = null, raw = null;
      if (typeof it.getAsFileSystemHandle === 'function') {
        try { handleP = it.getAsFileSystemHandle(); } catch (_) { handleP = null; }
      }
      if (typeof it.webkitGetAsEntry === 'function') {
        try { legacy = it.webkitGetAsEntry(); } catch (_) { legacy = null; }
      }
      if (typeof it.getAsFile === 'function') {
        try { raw = it.getAsFile(); } catch (_) { raw = null; }
      }
      caps.push({ handleP: handleP, legacy: legacy, raw: raw, isDir: !!(legacy && legacy.isDirectory) });
    }
    if (!caps.length) return { files: plainFiles, failed: 0 };

    function pushFile(f, prefix) {
      if (!f || OS_JUNK[f.name]) return;
      // 浏览器不会给拖入的文件带相对路径，这里补上，便于在映射表里追溯
      if (prefix && !f.webkitRelativePath) {
        try { Object.defineProperty(f, 'webkitRelativePath', { value: prefix + f.name }); } catch (e) { /* noop */ }
      }
      out.push(f);
    }

    // —— ① 新句柄接口：FileSystemHandle 递归
    async function walkHandle(h, prefix) {
      if (!h) return false;
      if (h.kind === 'file') {
        try { pushFile(await h.getFile(), prefix); return true; } catch (_) { return false; }
      }
      if (h.kind === 'directory') {
        if (h.name === '__MACOSX') return true; // macOS 压缩包解出来的元数据目录，整夹跳过
        try {
          for await (const sub of h.values()) {
            await walkHandle(sub, prefix + h.name + '/');
          }
          return true;
        } catch (_) { return false; }
      }
      return false;
    }

    // —— ② 旧条目接口：FileSystemEntry 递归
    async function walkLegacy(entry, prefix) {
      if (entry.isFile) {
        try {
          const f = await new Promise(function (res, rej) { entry.file(res, rej); });
          pushFile(f, prefix);
          return true;
        } catch (e) { return false; }
      }
      if (entry.isDirectory) {
        const reader = entry.createReader();
        try {
          for (;;) {
            const batch = await new Promise(function (res, rej) { reader.readEntries(res, rej); });
            if (!batch.length) break;
            for (const e of batch) {
              const ok = await walkLegacy(e, prefix + entry.name + '/');
              if (!ok) failed += 1;
            }
          }
          return true;
        } catch (er) { return false; }
      }
      return false;
    }

    for (const c of caps) {
      let done = false;
      if (c.handleP) {
        let h = null;
        try { h = await c.handleP; } catch (_) { h = null; }
        done = await walkHandle(h, '');
      }
      if (!done && c.legacy) done = await walkLegacy(c.legacy, '');
      if (!done) {
        if (c.raw && !c.isDir) pushFile(c.raw, ''); // ③ 兜底：只收确定不是文件夹的
        else failed += 1; // 已知是文件夹却读不出 → 明确报失败，绝不当文件入队
      }
    }
    return { files: out, failed: failed };
  }
  // 仅供自动化探针调用（无副作用钩子，不参与业务逻辑）
  window.__collectEntries = collectEntries;

  ['dragenter', 'dragover'].forEach(function (t) {
    el.drop.addEventListener(t, function (ev) {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'copy';
      el.drop.classList.add('over');
    });
  });
  ['dragleave', 'dragend'].forEach(function (t) {
    el.drop.addEventListener(t, function (ev) {
      ev.preventDefault();
      if (!ev.relatedTarget || !el.drop.contains(ev.relatedTarget)) el.drop.classList.remove('over');
    });
  });
  el.drop.addEventListener('drop', async function (ev) {
    ev.preventDefault();
    el.drop.classList.remove('over');
    if (state.running) {
      showNotice('正在处理中，请等这一轮结束后再添加文件。');
      return;
    }
    let res;
    try {
      res = await collectEntries(ev.dataTransfer);
    } catch (e) {
      showNotice('读取拖入的内容失败（' + ((e && e.message) || e) + '）。'
        + '请改用下方的「选择文件夹」按钮，或先把文件存到本地再拖。');
      return;
    }
    const n = addFiles(res.files);
    if (res.failed) showNotice('有 ' + res.failed + ' 项内容浏览器读不了，已跳过；其余已正常加入。');
    if (!res.files.length) {
      showNotice('没有读取到任何文件。若是拖文件夹：请改用「选择文件夹」按钮试试；'
        + '若从微信、钉钉等聊天窗口直接拖：请先另存到本地（访达）再拖入。');
    } else if (!n && !res.failed) {
      showNotice('加入的文件与列表中已有的重复，或均被跳过，未新增。');
    }
  });

  el.drop.addEventListener('click', function (ev) {
    if (ev.target.closest('.mini')) return;
    el.picker.click();
  });
  el.drop.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); el.picker.click(); }
  });
  el.picker.addEventListener('change', function () { addFiles(el.picker.files); el.picker.value = ''; });
  el.btnDir.addEventListener('click', function (ev) { ev.stopPropagation(); el.dirpicker.click(); });
  el.dirpicker.addEventListener('change', function () { addFiles(el.dirpicker.files); el.dirpicker.value = ''; });

  el.btnSample.addEventListener('click', function (ev) {
    ev.stopPropagation();
    const f = new File([DZ.SAMPLE_TEXT], '示例_自检.txt', { type: 'text/plain' });
    addFiles([f]);
  });

  el.nameMode.addEventListener('change', function () {
    el.saltField.hidden = el.nameMode.value !== 'hash';
    recheckInheritMode();
  });
  el.geoMode.addEventListener('change', recheckInheritMode);
  if (el.seqMode) el.seqMode.addEventListener('change', recheckInheritMode);
  el.sealSecret.addEventListener('change', function () {
    const on = el.sealSecret.checked;
    el.sealPassField.hidden = !on;
    el.sealWarn.hidden = !on;
    if (on) el.sealPass.focus();
    updateCfgMeta();
  });
  // v4.0.x：沿用历史映射。读取 CSV → 暂存到 state.inherit，执行时 importMappings。
  // 模式校验在导入时就做一次（提前报错，不用等到点"开始脱敏"），执行时再做一次兜底。
  el.inheritFile.addEventListener('change', async function () {
    const f = el.inheritFile.files && el.inheritFile.files[0];
    el.inheritFile.value = '';
    if (!f) return;
    let text;
    try { text = await f.text(); }
    catch (e) { showInherit('bad', '读取失败：' + f.name); return; }
    const parsed = DZ.parseMappingCSV(text);
    const IMPORTABLE = { '姓名': 1, '客户名称': 1, '省份': 1, '地市': 1, '地名': 1 };
    const usable = parsed.entries.filter(function (e) { return IMPORTABLE[e.type] && e.original && e.masked; });
    if (!usable.length) {
      showInherit('bad', '「' + f.name + '」里没有可沿用的假名条目（需要 姓名/客户名称/省份/地市/地名 列）');
      return;
    }
    // 提前校验模式：用当前选项构造一个临时 mapper 试导入
    const probe = new DZ.Mapper({
      nameMode: el.nameMode.value, geoMode: el.geoMode.value,
      seqMode: el.seqMode ? el.seqMode.value : 'alpha', salt: el.salt.value,
    });
    const trial = probe.importMappings(usable, parsed.meta);
    if (trial.error) { showInherit('bad', trial.error); return; }
    state.inherit = { name: f.name, entries: usable, meta: parsed.meta };
    showInherit('ok', '已载入「' + f.name + '」：可沿用 ' + usable.length + ' 条假名' +
      (parsed.meta && parsed.meta.nameMode ? '' : '（老版映射表，无模式记录，未校验模式一致性）'));
    el.inheritClear.hidden = false;
    updateCfgMeta();
  });
  el.inheritClear.addEventListener('click', function () {
    state.inherit = null;
    showInherit('', '');
    el.inheritClear.hidden = true;
    updateCfgMeta();
  });
  function showInherit(cls, msg) {
    el.inheritInfo.className = 'inherit-info' + (cls ? ' ' + cls : '');
    el.inheritInfo.textContent = msg;
    el.inheritInfo.hidden = !msg;
  }
  /** 已载入历史映射时，模式下拉一改就即时提示不一致（不必等到点"开始脱敏"报错） */
  function recheckInheritMode() {
    if (!state.inherit) return;
    const probe = new DZ.Mapper({
      nameMode: el.nameMode.value, geoMode: el.geoMode.value,
      seqMode: el.seqMode ? el.seqMode.value : 'alpha', salt: el.salt.value,
    });
    const trial = probe.importMappings(state.inherit.entries, state.inherit.meta);
    if (trial.error) showInherit('bad', trial.error);
    else showInherit('ok', '已载入「' + state.inherit.name + '」：可沿用 ' + state.inherit.entries.length + ' 条假名');
  }
  el.btnClear.addEventListener('click', clearAll);
  el.btnRun.addEventListener('click', analyze);
  el.btnApply.addEventListener('click', applyRun);
  el.btnResetCfg.addEventListener('click', resetSuggestions);
  el.btnExportCfg.addEventListener('click', exportConfig);

  // ------------------------------------------------------------------ 第一步：识别
  function sheetsOf(it) {
    return it.profile && it.profile.sheets ? it.profile.sheets : [];
  }

  function countMaskable(it) {
    let n = 0;
    sheetsOf(it).forEach(function (s) {
      s.fields.forEach(function (f) {
        if (!f.removed && f.enabled && f.type !== NO_MASK) n += 1;
      });
    });
    return n;
  }

  async function analyzeOne(it) {
    let f = it.file;
    const kind = DZ.kindOf(DZ.extOf(f.name));
    if (kind === 'text' && f.size > DZ.LARGE_FILE_BYTES) {
      // 大文本只读前 2 MB 看形态，避免识别阶段就整份读进内存
      f = new File([f.slice(0, TEXT_PROBE_BYTES)], f.name, { type: f.type });
      it.sampled = true;
    }
    return DZ.analyzeFile(f, { encoding: el.encoding.value, inherit: state.inherit || undefined });
  }

  async function analyze() {
    if (state.running) return;
    const targets = activeItems();
    if (!targets.length) return;

    state.running = true;
    state.phase = 'analyze';
    el.summary.hidden = true;
    el.notice.hidden = true;
    el.globalbar.hidden = false;
    el.globalfill.style.width = '0%';
    el.globaltext.textContent = '正在识别字段…';
    setStep(1);
    refreshChrome();
    await tick();

    let done = 0;
    for (const it of targets) {
      setState(it, 'running', { pct: 0, msg: '识别字段…', badge: '识别中' });
      el.globaltext.textContent = '正在识别 ' + it.file.name;
      await tick();

      try {
        it.profile = await analyzeOne(it);
        // 给每个"清单"打上类型：文本/Word 按信息类型成行，表格/Excel 按列成行
        const isType = isTextKind(it.profile.kind);
        it.profile.sheets.forEach(function (s) { s.kind = isType ? 'type' : 'column'; });
        it.analyzeError = null;
        it.result = null;
        const n = countMaskable(it);
        setState(it, 'pending', {
          pct: 1,
          msg: '已识别 · ' + n + ' 个字段建议脱敏',
          badge: '待确认',
        });
      } catch (e) {
        it.profile = null;
        it.analyzeError = (e && e.message) || String(e);
        setState(it, 'error', { pct: 0, msg: '识别失败 · ' + it.analyzeError });
      }

      done += 1;
      el.globalfill.style.width = Math.round((done / targets.length) * 100) + '%';
      el.globaltext.textContent = '已识别 ' + done + '/' + targets.length;
      await tick();
    }

    state.running = false;
    state.phase = 'confirm';
    el.globalbar.hidden = true;
    refreshChrome();
    renderConfig();
    // 识别完成 → 自动切到「字段确认」页（有可确认项时），不再滚动定位
    setStep(el.configPanel.hidden ? 1 : 2);
  }

  // ------------------------------------------------------------------ 第二步：字段确认
  function fieldVisible(sheet, f) {
    if (f.removed) return false;
    // v3.6：文本类默认只显示有命中的类型；但版式层给出「标题姓名」候选时也要显示，
    // 否则用户看不到这些裸姓名，也就没法决定是否脱敏。
    if (sheet.kind === 'type') return f.hits > 0 || f.revived || (f.names && f.names.length > 0);
    return true;
  }

  function fieldCandidates(sheet) {
    return sheet.fields.filter(function (f) { return !fieldVisible(sheet, f); });
  }

  function riskHigh(type) {
    const lv = DZ.TYPE_LEVEL[type] || '';
    return lv === '禁止' || lv === '极高' || lv === '高';
  }

  function confBadge(f) {
    const conf = f.confidence;
    if (!conf || conf === 'none') return null;
    const label = conf === 'high' ? '高' : conf === 'medium' ? '中' : '低';
    const span = document.createElement('span');
    span.className = 'conf conf-' + conf;
    span.textContent = label;
    span.title = '识别置信度：' + label +
      (f.source === 'both' ? '（表头与列内容一致）'
        : f.source === 'value' ? '（按列内容形态判断）'
          : f.source === 'header' ? '（按表头关键词判断）' : '');
    return span;
  }

  function ruleSelect(f) {
    const sel = document.createElement('select');
    let group = null;
    let gEl = null;

    RULE_CHOICES.forEach(function (c) {
      if (c.group) {
        if (c.group !== group) {
          group = c.group;
          gEl = document.createElement('optgroup');
          gEl.label = group;
          sel.appendChild(gEl);
        }
      } else {
        gEl = null;
        group = null;
      }
      const opt = document.createElement('option');
      opt.value = c.value;
      opt.textContent = c.label || c.value;
      (gEl || sel).appendChild(opt);
    });

    sel.value = f.type;
    sel.addEventListener('change', function () {
      f.type = sel.value;
      if (f.type === NO_MASK) f.enabled = false;
      else f.enabled = true;
      syncRow(sel.closest('tr'), f);
      updateCfgMeta();
    });
    return sel;
  }

  function syncRow(tr, f) {
    if (!tr) return;
    tr.classList.toggle('off', !f.enabled || f.type === NO_MASK);
    tr.classList.toggle('nohit', f.type === NO_MASK);
    const ck = tr.querySelector('td.ck input');
    if (ck && ck.checked !== !!f.enabled) ck.checked = !!f.enabled;
  }

  function hitsCell(f) {
    if (!f.enabled || f.type === NO_MASK) return '—';
    if (f.type !== f.suggested) return '—';
    if (!f.hits) return '0';
    return '≈ ' + f.hits;
  }

  function buildTable(it, sheet) {
    const isText = sheet.kind === 'type';
    const wrap = document.createElement('div');
    wrap.className = 'cfg-scroll';

    const table = document.createElement('table');
    table.className = 'cfg';

    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    (isText
      ? ['', '信息类型', '脱敏效果（样例）', '风险等级', '命中处数', '']
      : ['', '字段', '脱敏效果（样例）', '脱敏规则', '预计命中', '']
    ).forEach(function (t) {
      const th = document.createElement('th');
      th.textContent = t;
      htr.appendChild(th);
    });
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    const rows = sheet.fields.filter(function (f) { return fieldVisible(sheet, f); });

    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.className = 'cfg-none';
      td.colSpan = 6;
      td.textContent = isText
        ? '未识别到需要脱敏的信息类型——可以直接产出（产物与原文一致），也可以手工指定要处理的类型。'
        : '全部列已删除。点下方「＋ 添加字段」可从列清单里恢复。';
      tr.appendChild(td);
      tbody.appendChild(tr);
    }

    rows.forEach(function (f) {
      const tr = document.createElement('tr');

      const tdCk = document.createElement('td');
      tdCk.className = 'ck';
      const ck = document.createElement('input');
      ck.type = 'checkbox';
      ck.checked = !!f.enabled;
      ck.title = '勾选 = 这一列/这一类型要脱敏';
      ck.addEventListener('change', function () {
        f.enabled = ck.checked;
        if (f.enabled && f.type === NO_MASK) {
          f.type = f.suggested !== NO_MASK ? f.suggested : GENERIC;
          const sel = tr.querySelector('td.rl select');
          if (sel) sel.value = f.type;
        }
        syncRow(tr, f);
        const ht = tr.querySelector('td.ht');
        if (ht) ht.textContent = hitsCell(f);
        updateCfgMeta();
      });
      tdCk.appendChild(ck);

      const tdFld = document.createElement('td');
      tdFld.className = 'fld';
      const nm = document.createElement('span');
      nm.className = 'fname2';
      nm.textContent = f.label;
      nm.title = f.label + (f.col >= 0 ? '（第 ' + (f.col + 1) + ' 列）' : '');
      tdFld.appendChild(nm);
      const badge = confBadge(f);
      if (badge && !isText) tdFld.appendChild(badge);
      // PDF：中文类走遮盖（黑块），数字类走掩码——都在勾选前标清楚
      if (f.inPlaceOk === 'cover') {
        const tag = document.createElement('span');
        tag.className = 'inplace-cover';
        tag.textContent = '黑块遮盖';
        tag.title = f.inPlaceNote || '在原位置绘制黑块，原文彻底删除，排版不变';
        tdFld.appendChild(tag);
      } else if (f.inPlaceOk === false) {
        const tag = document.createElement('span');
        tag.className = 'inplace-no';
        tag.textContent = 'PDF 不可脱';
        tag.title = f.inPlaceNote || 'PDF 字体里没有替换所需字形，无法原位脱敏';
        tdFld.appendChild(tag);
      }

      const tdSmp = document.createElement('td');
      tdSmp.className = 'smp';
      const smp = (f.samples && f.samples.length) ? f.samples.join('、') : '—';
      tdSmp.textContent = smp;
      tdSmp.title = smp;
      // v3.6：版式层提示的"标题姓名"——裸姓名规则层猜不出，这里标出来让用户决定
      if (isText && f.names && f.names.length) {
        const tag = document.createElement('span');
        tag.className = 'laytag';
        tag.textContent = '标题';
        tag.title = '这些名字出现在标题 / 落款位置（字号明显大于正文），规则层无法判断是否为姓名，请核对后决定是否勾选「姓名」';
        tdSmp.appendChild(tag);
      }

      const tdRl = document.createElement('td');
      tdRl.className = 'rl';
      if (isText) {
        const lv = document.createElement('span');
        const level = DZ.TYPE_LEVEL[f.type] || '低';
        lv.className = 'lv lv-' + level;
        lv.textContent = level;
        const cat = DZ.TYPE_CAT[f.type];
        const catName = cat ? (DZ.CATEGORY_MAP.get(cat) || ['', ''])[1] : '';
        tdRl.appendChild(lv);
        if (catName) {
          const s = document.createElement('span');
          s.className = 'catsm';
          s.textContent = cat + '.' + catName;
          tdRl.appendChild(s);
        }
      } else {
        tdRl.appendChild(ruleSelect(f));
      }

      const tdHt = document.createElement('td');
      tdHt.className = 'ht';
      tdHt.textContent = hitsCell(f);

      const tdOp = document.createElement('td');
      tdOp.className = 'op';

      tr.appendChild(tdCk);
      tr.appendChild(tdFld);
      tr.appendChild(tdSmp);
      tr.appendChild(tdRl);
      tr.appendChild(tdHt);

      // v3.8 值级选择：有具体值清单的类型，给一个「逐项」展开按钮。
      // 场景：同一类型下 155 个客户名称，只想脱其中 3 家、其余保留。
      const hasVals = !!(f.values && f.values.length);
      if (hasVals) {
        const exp = document.createElement('button');
        exp.type = 'button';
        exp.className = 'cfg-expand';
        exp.textContent = '逐项 ';
        const nOff = f.values.filter(function (v) { return v.off; }).length;
        const nOv = f.values.filter(function (v) { return !!v.override; }).length;
        exp.textContent = '逐项(' + f.values.length +
          (nOff ? '，已留 ' + nOff : '') +
          (nOv ? '，已改 ' + nOv : '') + ')';
        exp.title = '展开这一类型的命中的具体值，可逐个决定是否脱敏、也可手工修正识别不准的值';
        exp.addEventListener('click', function () {
          f._open = !f._open;
          refreshFileBlock(it);
        });
        tdOp.appendChild(exp);
      }

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cfg-del';
      del.textContent = '×';
      del.title = '从清单中删除该字段（本列将原样保留）';
      del.addEventListener('click', function () {
        f.removed = true;
        f.enabled = false;
        refreshFileBlock(it);
      });
      tdOp.appendChild(del);
      tr.appendChild(tdOp);

      syncRow(tr, f);
      tbody.appendChild(tr);

      // 展开后的值清单行
      if (hasVals && f._open) {
        const vr = document.createElement('tr');
        vr.className = 'valrow';
        const vtd = document.createElement('td');
        vtd.colSpan = 6;
        const wrap2 = document.createElement('div');
        wrap2.className = 'vallist';

        const bar = document.createElement('div');
        bar.className = 'valbar';
        const info = document.createElement('span');
        info.className = 'valinfo';
        const nOn = f.values.filter(function (v) { return !v.off; }).length;
        info.textContent = '共 ' + f.values.length + ' 个具体值 · 脱敏 ' + nOn + ' 个 · 保留 ' + (f.values.length - nOn) + ' 个';
        bar.appendChild(info);
        [['on', '全脱'], ['off', '全留']].forEach(function (pp) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'mini';
          b.textContent = pp[1];
          b.addEventListener('click', function () {
            f.values.forEach(function (v) { v.off = (pp[0] === 'off'); });
            refreshFileBlock(it);
          });
          bar.appendChild(b);
        });
        const flt = document.createElement('input');
        flt.type = 'search';
        flt.className = 'valfilter';
        flt.placeholder = '筛选（如 供电局）';
        // 勾选某个值会触发整块重建；筛选词与滚动位置存在字段对象上，
        // 重建后原样恢复，用户不用重新输入、也不会跳回列表顶部。
        flt.value = f._filter || '';
        flt.addEventListener('input', function () {
          f._filter = flt.value;
          const q = flt.value.trim();
          wrap2.querySelectorAll('.valitem').forEach(function (el2) {
            const hit = !q || (el2.dataset.val || '').indexOf(q) >= 0;
            el2.hidden = !hit;
          });
        });
        bar.appendChild(flt);
        wrap2.appendChild(bar);

        const ul = document.createElement('div');
        ul.className = 'valitems';
        f.values.forEach(function (v) {
          const row = document.createElement('label');
          row.className = 'valitem' + (v.off ? ' is-off' : '');
          row.dataset.val = v.original;
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = !v.off;
          cb.addEventListener('change', function () {
            v.off = !cb.checked;
            refreshFileBlock(it);
          });
          const nm2 = document.createElement('span');
          nm2.className = 'valname';
          nm2.textContent = v.original;
          nm2.title = v.original;
          const mk = document.createElement('span');
          mk.className = 'valmask';
          mk.textContent = v.off ? '保留原文' : ('→ ' + v.masked);
          const ct = document.createElement('span');
          ct.className = 'valcnt';
          ct.textContent = '×' + v.count;
          row.appendChild(cb);
          row.appendChild(nm2);
          row.appendChild(mk);
          row.appendChild(ct);

          // v4.0：手工修正识别值——识别不可能百分百准（如整段被当成客户名），
          // 让用户点这里把「真正要脱敏的那一段」写出来。
          // v4.0：位置展开按钮——点开看这个值出现在哪几处，并能逐处决定脱不脱
          if (v.hits && v.hits.length) {
            const lo = document.createElement('button');
            lo.type = 'button';
            lo.className = 'valloc' + (v._openLoc ? ' is-on' : '');
            lo.textContent = '位置(' + v.hits.length + ')';
            lo.title = '查看这个值出现在哪几处，可逐处单独保留';
            lo.addEventListener('click', function (ev) {
              ev.preventDefault();
              ev.stopPropagation();
              v._openLoc = !v._openLoc;
              refreshFileBlock(it);
            });
            row.appendChild(lo);
          }

          const ed = document.createElement('button');
          ed.type = 'button';
          ed.className = 'valedit' + (v.override ? ' is-set' : '');
          ed.textContent = v.override ? '已改' : '改';
          ed.title = v.override
            ? '当前只脱敏：' + v.override + '（点此重改）'
            : '识别不准？手工指定这段里真正要脱敏的部分';
          ed.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            const cur = v.override || v.original;
            const changed = !!v.override;
            askText({
              title: changed ? '修改脱敏范围（当前已改）' : '手工修正脱敏范围',
              label: '识别值：' + v.original,
              value: cur,
              hint: changed
                ? '已改为「' + v.override + '」→ 实际脱敏：' + v.override +
                  '。填写要脱敏的那一段；点「恢复为原值」撤销本次修改，其它设置不受影响。'
                : '填写其中真正需要脱敏的那一段；留空或保持原样则恢复为整个值。',
              okText: '确定',
              // 「恢复为原值」始终显示：没改动时置灰，输入框一改就亮起来。
              // 点它 = 一步撤销，不必手工拼回原文，也不丢其它已改的值。
              resetText: '恢复为原值',
              resetActive: changed      // 这个值当前是否已被改过
            }).then(function (next) {
              // null = 点「取消」/Esc/点遮罩：关闭弹窗，保留当前已改状态。
              // 要撤销请用弹窗里的「恢复为原值」——两者语义不同，不能混。
              if (next === null) return;
              const val = String(next).trim();
              // 空串或等于原值 = 撤销修改，回到自动识别的整值
              if (!val || val === v.original) delete v.override;
              else v.override = val;
              refreshFileBlock(it);
            });
          });
          row.appendChild(ed);

          ul.appendChild(row);

          // v4.0：展开的位置明细——逐个位置一行，可单独保留/脱敏
          if (v._openLoc && v.hits && v.hits.length) {
            const locRow = document.createElement('div');
            locRow.className = 'loclist';
            const hdr = document.createElement('div');
            hdr.className = 'lochead';
            hdr.textContent = '出现在以下 ' + v.hits.length + ' 处（可单独选择保留原文）';
            locRow.appendChild(hdr);
            v.hits.forEach(function (h, hi) {
              const lr = document.createElement('label');
              lr.className = 'locitem';
              const lcb = document.createElement('input');
              lcb.type = 'checkbox';
              // 默认脱；勾掉 = 这一处保留原文
              lcb.checked = !(v.offHits && v.offHits[hi]);
              lcb.addEventListener('change', function () {
                // 只记状态，真正注入 mapper 在执行阶段（applyRun）统一做，
                // 因为确认页渲染时 mapper 还没创建。
                if (!v.offHits) v.offHits = {};
                if (lcb.checked) delete v.offHits[hi];
                else v.offHits[hi] = true;
                lr.classList.toggle('is-off', !lcb.checked);
              });
              const lt = document.createElement('span');
              lt.className = 'loclab';
              if (h.file) lt.title = h.file;
              lr.appendChild(lcb);
              lr.appendChild(lt);

              // v4.0：**每个位置单独改**——同一公司名在不同格子里可以脱成不同结果，
              // 或者只脱其中一段。整值的「改」做不到这种粒度。
              const hv = (v.hitOverrides && v.hitOverrides[hi]) || null;
              // 注意顺序：先 textContent 再 appendChild，反过来会被 textContent 清掉
              lt.textContent = (h.label || ('第 ' + (hi + 1) + ' 处'));
              if (hv) {
                const tag = document.createElement('span');
                tag.className = 'lochit-edit';
                tag.textContent = ' → 只脱「' + (hv.replacement || '') + '」';
                lt.appendChild(tag);
              }
              const hed = document.createElement('button');
              hed.type = 'button';
              hed.className = 'locedit' + (hv ? ' is-set' : '');
              hed.textContent = hv ? '已改' : '改';
              hed.title = hv
                ? '这一处只脱「' + (hv.replacement || '') + '」，其余原样保留（点此重改）'
                : '只改这一处：单独指定这里要脱敏的那一段';
              hed.addEventListener('click', function (ev) {
                ev.preventDefault();
                ev.stopPropagation();
                // 语义与整值「改」保持一致：这里填的是**这一处真正要脱敏的那一段**，
                // 其余部分原样保留。
                // 例：识别值「东溪宏源工程机械有限公司」，填「东溪宏源工程机械」
                //     → 输出「单位X有限公司」（后半截保住），而不是把后半截抹掉。
                askText({
                  title: '单独修改这一处',
                  label: (h.label || ('第 ' + (hi + 1) + ' 处')) + ' · 识别值：' + v.original,
                  value: hv && hv.replacement ? hv.replacement : v.original,
                  hint: '填写这一处真正要脱敏的那一段，其余部分原样保留。\n' +
                    '例：识别值「东溪宏源工程机械有限公司」，只填「东溪宏源工程机械」，\n' +
                    '输出就是「单位C有限公司」（「有限公司」保留不动）。\n' +
                    '留空或填回识别值 = 跟随该值的统一设置。\n' +
                    '导出的对应关系表已记录这一处的产出，可以正常还原。',
                  okText: '确定',
                  resetText: '恢复为原值',
                  resetActive: !!hv
                }).then(function (next) {
                  if (next === null) return;
                  const val = String(next).trim();
                  if (!v.hitOverrides) v.hitOverrides = {};
                  if (!val || val === v.original) delete v.hitOverrides[hi];
                  else v.hitOverrides[hi] = { replacement: val };
                  refreshFileBlock(it);
                });
              });
              lr.appendChild(hed);
              locRow.appendChild(lr);
            });
            ul.appendChild(locRow);
          }
        });
        wrap2.appendChild(ul);
        vtd.appendChild(wrap2);
        vr.appendChild(vtd);
        tbody.appendChild(vr);

        // 重建后恢复：① 已保存的筛选词要立刻生效（不能只写进 input 值）
        // ② 列表滚动位置回到原处（否则勾一下第 80 项就跳回顶部，找不到刚才那条）
        if (f._filter) {
          const q = f._filter.trim();
          ul.querySelectorAll('.valitem').forEach(function (el2) {
            const hit = !q || (el2.dataset.val || '').indexOf(q) >= 0;
            el2.hidden = !hit;
          });
        }
        if (f._scroll) ul.scrollTop = f._scroll;
        ul.addEventListener('scroll', function () { f._scroll = ul.scrollTop; });
      }
    });

    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function applyAll(sheet, mode) {
    sheet.fields.forEach(function (f) {
      if (f.removed) return;
      if (mode === 'all') {
        if (sheet.kind === 'type' && !(f.hits > 0 || f.revived)) return;
        if (f.type === NO_MASK) f.type = f.suggested !== NO_MASK ? f.suggested : GENERIC;
        f.enabled = true;
      } else if (mode === 'none') {
        f.enabled = false;
      } else if (mode === 'risk') {
        const on = riskHigh(f.type) && (sheet.kind !== 'type' || f.hits > 0 || f.revived);
        f.enabled = on;
      }
    });
  }

  function addButton(it, sheet) {
    const cands = fieldCandidates(sheet);
    const wrap = document.createElement('div');

    if (!cands.length) {
      const p = document.createElement('div');
      p.className = 'cfg-none';
      p.style.padding = '8px 16px 11px';
      p.textContent = sheet.kind === 'type'
        ? '内置 14 类信息类型已全部列出。'
        : '该表全部列都已在清单中。';
      wrap.appendChild(p);
      return wrap;
    }

    // 文本类：识别出的类型就是全部要做的事，"没命中的类型"不该变成待办事项推给用户。
    // 这里只留一个不显眼的次要入口，不显示数量、不诱导点击。
    const isType = sheet.kind === 'type';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = isType ? 'cfg-add-more' : 'cfg-add';
    btn.textContent = isType
      ? '还有其他信息要脱敏？手工添加类型'
      : '＋ 添加字段（' + cands.length + ' 个可选）';
    btn.addEventListener('click', function () {
      if (cands.length === 1) {
        revive(it, sheet, cands[0]);
        return;
      }
      const sel = document.createElement('select');
      sel.className = 'cfg-addsel';
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = '选择要加入的类型…';
      sel.appendChild(ph);
      cands.forEach(function (f, i) {
        const o = document.createElement('option');
        o.value = String(i);
        o.textContent = f.label + (f.col >= 0 ? '（第 ' + (f.col + 1) + ' 列）' : '');
        sel.appendChild(o);
      });
      sel.addEventListener('change', function () {
        if (sel.value === '') return;
        revive(it, sheet, cands[Number(sel.value)]);
      });
      sel.addEventListener('blur', function () { setTimeout(function () { sel.remove(); }, 120); });
      btn.replaceWith(sel);
      sel.focus();
    });
    wrap.appendChild(btn);
    return wrap;
  }

  function revive(it, sheet, f) {
    f.removed = false;
    f.revived = true;
    f.enabled = true;
    if (!f.type || f.type === NO_MASK) f.type = f.suggested !== NO_MASK ? f.suggested : GENERIC;
    refreshFileBlock(it);
  }

  function fileBlock(it) {
    const box = document.createElement('div');
    box.className = 'cfg-file';
    box.dataset.id = String(it.id);

    if (it.analyzeError) {
      const hd = document.createElement('div');
      hd.className = 'cfg-file-hd';
      const nm = document.createElement('span');
      nm.className = 'fname';
      nm.textContent = it.label;
      const meta = document.createElement('span');
      meta.className = 'fmeta';
      meta.textContent = '无法识别';
      hd.appendChild(nm);
      hd.appendChild(meta);
      const w = document.createElement('p');
      w.className = 'cfg-warn';
      w.textContent = it.analyzeError;
      box.appendChild(hd);
      box.appendChild(w);
      return box;
    }

    const profile = it.profile;
    const sheets = sheetsOf(it);
    const kindName = KIND_NAME[profile.kind] || '文件';

    const hd = document.createElement('div');
    hd.className = 'cfg-file-hd';
    const nm = document.createElement('span');
    nm.className = 'fname';
    nm.textContent = it.label;
    nm.title = it.label;
    const meta = document.createElement('span');
    meta.className = 'fmeta';
    const bits = [kindName];
    if (profile.kind === 'xlsx') bits.push(sheets.length + ' 个工作表');
    if (!isTextKind(profile.kind)) {
      const rows = sheets.reduce(function (a, s) { return Math.max(a, s.rowCount || 0); }, 0);
      const cols = sheets.reduce(function (a, s) { return Math.max(a, s.colCount || 0); }, 0);
      bits.push('约 ' + rows + ' 行');
      bits.push(cols + ' 列');
    } else {
      bits.push('约 ' + (sheets[0] && sheets[0].rowCount) + ' 行');
    }
    if (it.sampled) bits.push('抽样前 2 MB 识别');
    bits.push('建议脱敏 ' + countMaskable(it) + ' 项');
    meta.textContent = bits.join(' · ');

    const tools = document.createElement('div');
    tools.className = 'cfg-tools';
    const manyCols = !isTextKind(profile.kind) && sheets.some(function (s) { return s.colCount > 16; });
    if (manyCols) {
      const only = document.createElement('button');
      only.type = 'button';
      only.className = 'mini';
      only.textContent = '只看需脱敏';
      only.title = '隐藏判定为「不脱敏」的列';
      only.addEventListener('click', function () {
        const on = box.classList.toggle('only-hit');
        only.textContent = on ? '显示全部列' : '只看需脱敏';
      });
      tools.appendChild(only);
    }
    [['all', '全选'], ['risk', '仅高风险'], ['none', '全不选']].forEach(function (p) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mini';
      b.textContent = p[1];
      b.addEventListener('click', function () {
        sheets.forEach(function (s) { applyAll(s, p[0]); });
        refreshFileBlock(it);
      });
      tools.appendChild(b);
    });

    hd.appendChild(nm);
    hd.appendChild(meta);
    hd.appendChild(tools);
    box.appendChild(hd);

    if (profile.classified) {
      const w = document.createElement('p');
      w.className = 'cfg-warn';
      w.textContent = '该文件命中法定密级标识（国家秘密）。本工具禁止处理此类文件，点击脱敏将弹出警告并直接阻断。';
      box.appendChild(w);
    }

    // PDF：说明哪些类型在 PDF 里做不了（要在勾选前说，不能等跑完才发现）
    if (profile.kind === 'pdf') {
      const bad = [];
      sheets.forEach(function (sh) {
        sh.fields.forEach(function (f) {
          if (f.inPlaceOk === 'cover' && f.hits > 0 && bad.indexOf(f.type) < 0) bad.push(f.type);
        });
      });
      const n = document.createElement('p');
      n.className = bad.length ? 'cfg-warn' : 'cfg-note';
      if (bad.length) {
        n.textContent = 'PDF 原位脱敏：数字/字母类（手机号、身份证、银行卡、邮箱、IP、车牌、护照）'
          + '改成 138****5678 这样的等长掩码，无痕迹；'
          + bad.join('、') + ' 这类中文内容会在原位置绘制黑块遮盖（原文彻底删除，'
          + '不可复制、不可搜索）。两种方式都不改动排版，产物仍是 PDF。';
      } else {
        n.textContent = 'PDF 原位脱敏：只替换文字内容，排版、字体、图片、表格线全部保持原样，产物仍是 PDF。';
      }
      box.appendChild(n);
    }

    const noHeader = sheets.some(function (s) { return s.kind !== 'type' && s.headerRow < 0; });
    if (noHeader) {
      const n = document.createElement('p');
      n.className = 'cfg-note';
      n.textContent = '未识别到表头：列名以「第 N 列」代替，类型只能靠列里的值推断，置信度可能偏低。' +
        '含有零散敏感信息（如备注里夹着手机号）的列，把规则改成「通用规则」更稳妥。';
      box.appendChild(n);
    }

    const multi = profile.kind === 'xlsx' && sheets.length > 1;

    sheets.forEach(function (s) {
      const sh = document.createElement('div');
      sh.className = 'js-sheet';

      if (multi) {
        const sub = document.createElement('div');
        sub.className = 'cfg-sheet-hd';
        const b = document.createElement('b');
        b.textContent = '工作表：' + s.name;
        const t = document.createElement('span');
        t.textContent = s.fields.filter(function (f) { return !f.removed && f.enabled && f.type !== NO_MASK; }).length +
          ' / ' + s.fields.length + ' 项脱敏';
        sub.appendChild(b);
        sub.appendChild(t);
        sh.appendChild(sub);
      }

      sh.appendChild(buildTable(it, s));
      sh.appendChild(addButton(it, s));
      box.appendChild(sh);
    });

    return box;
  }

  function refreshFileBlock(it) {
    if (!it) return;
    const old = el.cfgBody.querySelector('.cfg-file[data-id="' + it.id + '"]');
    if (old) old.replaceWith(fileBlock(it));
    updateCfgMeta();
  }

  function renderConfig() {
    const files = state.items.filter(function (it) { return it.profile || it.analyzeError; });
    el.cfgBody.innerHTML = '';
    files.forEach(function (it) {
      el.cfgBody.appendChild(fileBlock(it));
    });
    el.configPanel.hidden = files.length === 0;
    updateCfgMeta();
    refreshSubTabs();

    if (!files.length) {
      showNotice('没有可识别的文件。请确认文件类型（支持 txt / csv / tsv / xlsx / xlsm / docx / doc 等 30 类扩展名）。');
    }
  }

  function updateCfgMeta() {
    const files = state.items.filter(function (it) { return it.profile; });
    let nMask = 0;
    let nHit = 0;
    let nFile = 0;
    files.forEach(function (it) {
      let c = 0;
      let h = 0;
      sheetsOf(it).forEach(function (s) {
        s.fields.forEach(function (f) {
          if (f.removed || !f.enabled || f.type === NO_MASK) return;
          c += 1;
          h += f.hits || 0;
        });
      });
      if (c) { nFile += 1; nMask += c; nHit += h; }
    });

    el.cfgCount.textContent = String(files.length);
    el.cfgHint.textContent = files.length
      ? ('共 ' + files.length + ' 个文件 · ' + nMask + ' 项待脱敏 · 预计命中 ' + nHit + ' 处' +
        (nFile < files.length ? ' · ' + (files.length - nFile) + ' 个文件不做改动' : ''))
      : '';

    // 没有任何待脱敏项时不要卡住用户：文件本身没命中敏感信息也是一种正常结果，
    // 允许直接产出（原样副本 + 报告注明"未发现敏感信息"），审计场景需要这份记录。
    el.btnApply.disabled = state.running || files.length === 0;
    el.btnResetCfg.disabled = state.running || files.length === 0;
    el.btnExportCfg.disabled = state.running || files.length === 0;
    // PDF：统计"勾了但在 PDF 里脱不掉"的项数，决定按钮文案
    let nNoop = 0;
    files.forEach(function (it) {
      if (!it.profile || it.profile.kind !== 'pdf') return;
      sheetsOf(it).forEach(function (sh) {
        sh.fields.forEach(function (f) {
          if (f.inPlaceOk === false && !f.removed && f.enabled && f.type !== NO_MASK) nNoop += 1;
        });
      });
    });

    if (nMask && nNoop === nMask) {
      // 勾选的全是不支持的 → 必须提前说清楚，不能让用户以为点了就脱了
      el.btnApply.textContent = '勾选的信息 PDF 无法脱敏（' + nNoop + ' 项）';
    } else if (nMask) {
      el.btnApply.textContent = '按以上配置开始脱敏（' + nMask + ' 项）'
        + (nNoop ? '，其中 ' + nNoop + ' 项 PDF 不支持' : '');
    } else if (files.length) {
      el.btnApply.textContent = '文件无需脱敏，直接产出';
    } else {
      el.btnApply.textContent = '按以上配置开始脱敏';
    }
  }

  function resetSuggestions() {
    state.items.forEach(function (it) {
      sheetsOf(it).forEach(function (s) {
        s.fields.forEach(function (f) {
          f.removed = false;
          f.revived = false;
          f.type = f.suggested;
          f.enabled = f.suggested !== NO_MASK;
          if (s.kind === 'type' && !(f.hits > 0)) f.enabled = false;
        });
      });
    });
    renderConfig();
  }

  // ------------------------------------------------------------------ 第三步：按计划执行
  function compilePlan(it) {
    const profile = it.profile;
    if (isTextKind(profile.kind)) {
      const sheet = sheetsOf(it)[0];
      return { types: DZ.compileText(sheet ? sheet.fields : []).types };
    }
    const sheets = {};
    sheetsOf(it).forEach(function (s) {
      // 每个工作表都要给计划，否则该表会退回"自动识别"模式
      sheets[s.key] = DZ.compileSheet(s.fields, s.headerRow);
    });
    return { sheets: sheets };
  }

  async function applyRun() {
    if (state.running) return;
    const targets = state.items.filter(function (it) { return it.profile && !it.analyzeError; });
    if (!targets.length) return;

    // 封存口令先校验，避免跑完一轮才发现口令太短
    const sealOn = el.sealSecret.checked;
    const sealPass = el.sealPass.value || '';
    if (sealOn) {
      if (sealPass.length < DZ.MIN_PASSWORD) {
        showNotice('封存口令至少 ' + DZ.MIN_PASSWORD + ' 位。', 'warn');
        el.sealPass.focus();
        return;
      }
      if (!(window.crypto && window.crypto.subtle)) {
        showNotice('当前环境（非 HTTPS 且非 localhost）不支持 WebCrypto，无法加密密钥原文。请直接双击 HTML 打开，或改用 Edge/Chrome。', 'bad');
        return;
      }
    }
    // v4.0.x：沿用历史映射的模式校验前置，不一致直接拦下，不让用户白跑一轮
    if (state.inherit) {
      const probe = new DZ.Mapper({
        nameMode: el.nameMode.value, geoMode: el.geoMode.value,
        seqMode: el.seqMode ? el.seqMode.value : 'alpha', salt: el.salt.value,
      });
      const trial = probe.importMappings(state.inherit.entries, state.inherit.meta);
      if (trial.error) {
        showNotice(trial.error, 'bad');
        showSub('fields');
        recheckInheritMode();
        return;
      }
    }
    state.sealOn = sealOn;
    state.sealPass = sealPass;
    state.sealedCount = 0;
    state.sealError = '';

    state.running = true;
    state.phase = 'run';
    el.summary.hidden = true;
    el.notice.hidden = true;
    el.globalbar.hidden = false;
    el.globalfill.style.width = '0%';
    el.globaltext.textContent = '准备中…';
    updateCfgMeta();
    refreshChrome();
    // 跑的时候进度条在「结果」页里，先切过去让用户看到进度
    showSub('result');
    el.resultEmpty.hidden = true;
    await tick();

    const mapper = new DZ.Mapper({
      nameMode: el.nameMode.value,
      geoMode: el.geoMode.value,
      seqMode: el.seqMode ? el.seqMode.value : 'alpha',
      salt: el.salt.value,
      sealSecret: state.sealOn,
    });
    // v4.0.x：沿用历史映射（执行时兜底校验模式；app.js 导入时已校验过一次，
    // 这里防用户导入后又改了模式下拉）
    if (state.inherit) {
      const imp = mapper.importMappings(state.inherit.entries, state.inherit.meta);
      if (imp.error) throw new Error(imp.error);
      state.inheritApplied = imp.imported;
    }
    // v3.8 值级选择：把用户在确认页勾掉的具体值注入 mapper，
    // get() 遇到它们会原样返回，配合 text.js 的占位保护，保证"勾掉就是真不脱"。
    // v4.0：同时注入手工改写（v.override）——用户指定只脱敏其中某一段。
    let nSkip = 0, nEdit = 0, nHitSkip = 0, nHitEdit = 0;
    targets.forEach(function (it) {
      sheetsOf(it).forEach(function (sh) {
        sh.fields.forEach(function (f) {
          if (!f.values || !f.values.length) return;
          f.values.forEach(function (v) {
            if (v.off) { mapper.skipValue(f.type, v.original); nSkip += 1; }
            // v4.0：逐处跳过——同一值只有部分位置不脱
            if (v.offHits) {
              Object.keys(v.offHits).forEach(function (hi) {
                mapper.skipHit(f.type, v.original, Number(hi));
                nHitSkip += 1;
              });
            }
            // v4.0：按位置改写——每个位置各脱各的
            if (v.hitOverrides) {
              Object.keys(v.hitOverrides).forEach(function (hi) {
                const hv = v.hitOverrides[hi];
                if (!hv) return;
                mapper.setHitOverride(f.type, v.original, Number(hi), hv.replacement);
                nHitEdit += 1;
              });
            }
            if (v.override) {
              mapper.setOverride(f.type, v.original, v.override);
              nEdit += 1;
            }
          });
        });
      });
    });
    if (nSkip) console.log('[脱敏] 按用户选择跳过 ' + nSkip + ' 个具体值');
    if (nEdit) console.log('[脱敏] 按用户改写 ' + nEdit + ' 个具体值');
    if (nHitSkip) console.log('[脱敏] 按位置保留 ' + nHitSkip + ' 处');
    if (nHitEdit) console.log('[脱敏] 按位置改写 ' + nHitEdit + ' 处');
    state.mapper = mapper;

    const t0 = Date.now();
    let ok = 0, bad = 0, blocked = 0, finished = 0;

    for (const it of targets) {
      it.plan = compilePlan(it);
      const nMask = countMaskable(it);
      setState(it, 'running', { pct: 0, msg: '处理中…', badge: '处理中' });
      el.globaltext.textContent = '正在处理 ' + it.file.name;
      await tick();

      if (!nMask) {
        // 没有勾选任何字段：不假装脱敏，但也要给用户一份可归档的产物。
        // 原样复制 + 注明"未做任何替换"，审计场景需要这份"已检查、无命中"的记录。
        try {
          const buf = await it.file.arrayBuffer();
          it.result = {
            outName: DZ.outNameOf(it.file.name),
            blob: new Blob([buf], { type: it.file.type || 'application/octet-stream' }),
            hits: 0,
            ms: 0,
            notes: ['未发现需要脱敏的信息，产物与原文一致（未做任何替换）'],
          };
          setState(it, 'done', { pct: 1, msg: '完成 · 未发现敏感信息，产物与原文一致', note: '未做任何替换', badge: '完成' });
        } catch (e) {
          setState(it, 'error', { pct: 0, msg: '读取文件失败：' + ((e && e.message) || e), badge: '失败' });
          bad += 1;
          finished += 1;
          continue;
        }
        ok += 1;
        finished += 1;
        el.globalfill.style.width = Math.round((finished / targets.length) * 100) + '%';
        refreshChrome();
        continue;
      }

      try {
        const res = await DZ.processFile(it.file, {
          mapper: mapper,
          encoding: el.encoding.value,
          plan: it.plan,
        }, function (ratio, label) {
          setProgress(it, ratio, label);
        });
        it.result = res;
        // 状态消息要能一眼看出"有没有真脱"。
        // PDF 原位改写最怕的误判是"以为脱了实际没脱"，所以 0 替换时不能说"完成"。
        const nNoopDone = (function () {
          let c = 0;
          if (res.notes.some(function (n) { return /没有做任何替换/.test(n); })) {
            sheetsOf(it).forEach(function (sh) {
              sh.fields.forEach(function (f) {
                if (f.inPlaceOk === false && !f.removed && f.enabled && f.type !== NO_MASK) c += 1;
              });
            });
          }
          return c;
        })();
        if (!res.hits && nNoopDone) {
          setState(it, 'done', {
            pct: 1,
            msg: '未脱敏 · 勾选的 ' + nNoopDone + ' 项 PDF 无法原位脱敏',
            note: res.notes.join('；'),
            badge: '未脱敏',
          });
        } else {
          setState(it, 'done', {
            pct: 1,
            msg: '完成 · ' + (res.hits ? res.hits + ' 处替换' : '未发现敏感信息') + ' · 用时 ' + (res.ms / 1000).toFixed(2) + 's',
            note: res.notes.join('；'),
            badge: '完成',
          });
        }
        ok += 1;
      } catch (e) {
        const msg = (e && e.message) || String(e);
        if (e && e.code === 'BLOCKED') {
          setState(it, 'blocked', { pct: 1, msg: '已阻断 · ' + msg, badge: '已阻断' });
          showBlockModal(it.file.name, msg);
          blocked += 1;
        } else {
          setState(it, 'error', { pct: 0, msg: msg, badge: '失败' });
          bad += 1;
        }
      }

      finished += 1;
      el.globalfill.style.width = Math.round((finished / targets.length) * 100) + '%';
      el.globaltext.textContent = '已完成 ' + finished + '/' + targets.length;
      refreshChrome();
      await tick();
    }

    state.running = false;
    state.phase = 'done';

    // 密钥封存必须在导出映射表之前完成，
    // 否则 CSV 里躺着的是明文密码——比不加密更糟。
    if (mapper && state.sealOn && mapper.secretHits > 0) {
      el.globalbar.hidden = false;
      el.globalfill.style.width = '100%';
      el.globaltext.textContent = '正在加密密钥原文…';
      await tick();
      try {
        state.sealedCount = await DZ.sealMapper(mapper, state.sealPass);
      } catch (err) {
        state.sealError = (err && err.message) || String(err);
      }
    }

    el.globalbar.hidden = true;
    refreshChrome();
    updateCfgMeta();
    renderSummary({ ok: ok, bad: bad, blocked: blocked, secs: ((Date.now() - t0) / 1000).toFixed(2) });
    setStep(3);

    if (state.sealError) {
      showNotice('密钥封存失败：' + state.sealError + '。为防止明文密码写进映射表，映射表下载已禁用。', 'bad');
    } else if (state.sealedCount) {
      showNotice('已用口令封存 ' + state.sealedCount + ' 条密钥原文。还原时需要同一口令；口令遗失则该批密码无法还原。', 'warn');
    }
  }

  // ------------------------------------------------------------------ 结果汇总
  function renderSummary(st) {
    const mapper = state.mapper;
    const verdict = mapper ? mapper.verdict() : 'CLEAN';
    const ui = VERDICT_UI[verdict] || VERDICT_UI.CLEAN;

    el.verdict.className = 'verdict ' + ui.cls;
    el.verdictBadge.textContent = ui.badge;
    el.verdictTitle.textContent = ui.title;
    el.verdictDesc.textContent = ui.desc;

    const hits = mapper ? mapper.totalHits() : 0;
    const recs = mapper ? mapper.records.size : 0;

    el.stats.innerHTML = '';
    [
      ['成功文件', String(st.ok), st.ok ? 'ok' : ''],
      ['已阻断', String(st.blocked), st.blocked ? 'blk' : ''],
      ['失败文件', String(st.bad), st.bad ? 'err' : ''],
      ['命中敏感项', String(hits), ''],
      ['映射条目', String(recs), ''],
      ['总用时', st.secs + 's', ''],
    ].forEach(function (c) {
      const d = document.createElement('div');
      d.className = 'stat';
      const k = document.createElement('div');
      k.className = 'k';
      k.textContent = c[0];
      const v = document.createElement('div');
      v.className = 'v ' + c[2];
      v.textContent = c[1];
      d.appendChild(k);
      d.appendChild(v);
      el.stats.appendChild(d);
    });

    el.chips.innerHTML = '';
    if (mapper && hits) {
      const arr = Array.from(mapper.statsByType());
      arr.sort(function (a, b) { return b[1] - a[1]; });
      arr.forEach(function (pair) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = pair[0];
        const b = document.createElement('b');
        b.textContent = String(pair[1]);
        chip.appendChild(b);
        el.chips.appendChild(chip);
      });
    }

    el.catsBody.innerHTML = '';
    if (mapper) {
      mapper.auditRows().forEach(function (r) {
        const tr = document.createElement('tr');
        if (r.count) tr.className = 'hit'; else tr.className = 'zero';
        if (r.files.length) tr.title = '涉及文件：' + r.files.slice(0, 8).join('、') +
          (r.files.length > 8 ? ' 等 ' + r.files.length + ' 个' : '');

        const tdNo = document.createElement('td');
        tdNo.textContent = String(r.no);
        const tdName = document.createElement('td');
        tdName.textContent = r.name;
        const tdCnt = document.createElement('td');
        tdCnt.className = 'num';
        tdCnt.textContent = String(r.count);
        const tdLv = document.createElement('td');
        const lv = document.createElement('span');
        lv.className = 'lv lv-' + r.level;
        lv.textContent = r.level;
        tdLv.appendChild(lv);
        const tdAd = document.createElement('td');
        tdAd.textContent = r.advice;

        tr.appendChild(tdNo);
        tr.appendChild(tdName);
        tr.appendChild(tdCnt);
        tr.appendChild(tdLv);
        tr.appendChild(tdAd);
        el.catsBody.appendChild(tr);
      });
    }

    el.btnMap.disabled = !(mapper && recs > 0) || !!state.sealError;
    el.btnAudit.disabled = !mapper;
    el.btnAuditCsv.disabled = !mapper;
    el.summary.hidden = false;
    renderDlList();
    refreshSubTabs();
  }

  // ------------------------------------------------------------------ 审计报告（HTML）
  // 脱敏留痕的正式证据：自包含单文件 HTML，可直接打印为 PDF 归档。
  // 内容：工具版本 / 处理时间 / 参数 / 文件清单（含每个文件命中数与输出名）/
  //       12 类红线命中 / 按类型统计 / 每个脱敏件的 SHA-256 / 总体结论。
  // 不含任何原文（映射表才含原文，单独下载）。
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  async function sha256Hex(bytes) {
    const buf = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  async function auditHtml(mapper) {
    const verdict = mapper.verdict();
    const vLabel = DZ.verdictLabel(verdict);
    const hits = mapper.totalHits();
    const recs = mapper.records.size;
    const done = state.items.filter(downloadable);
    const blocked = state.items.filter(function (it) { return it.status === 'blocked'; });
    const failed = state.items.filter(function (it) { return it.status === 'error'; });

    // 每个脱敏件的完整性指纹
    const fileRows = [];
    for (const it of done) {
      const sum = await sha256Hex(await it.result.blob.arrayBuffer());
      fileRows.push('<tr><td>' + esc(it.label) + '</td><td>' + esc(it.result.outName) + '</td>' +
        '<td class="n">' + it.result.hits + '</td><td class="n">' + fmtSize(it.result.blob.size) + '</td>' +
        '<td class="mono">' + sum.slice(0, 16) + '…</td></tr>');
    }
    blocked.forEach(function (it) {
      fileRows.push('<tr class="blk"><td>' + esc(it.label) + '</td><td>—</td><td class="n">阻断</td>' +
        '<td class="n">—</td><td class="mono">命中国家秘密标识，不出具脱敏件</td></tr>');
    });
    failed.forEach(function (it) {
      fileRows.push('<tr class="err"><td>' + esc(it.label) + '</td><td>—</td><td class="n">失败</td>' +
        '<td class="n">—</td><td class="mono">' + esc(it.analyzeError || '处理失败') + '</td></tr>');
    });

    // 12 类红线
    const catRows = mapper.auditRows().map(function (r) {
      return '<tr class="' + (r.count ? 'hit' : 'zero') + '"><td class="n">' + r.no + '</td><td>' + esc(r.name) +
        '</td><td class="n">' + r.count + '</td><td>' + esc(r.level) + '</td><td>' + esc(r.advice) + '</td></tr>';
    }).join('');

    // 按类型统计
    const byType = Array.from(mapper.statsByType()).sort(function (a, b) { return b[1] - a[1]; });
    const typeRows = byType.map(function (p) {
      return '<tr><td>' + esc(p[0]) + '</td><td class="n">' + p[1] + '</td><td>' +
        esc(DZ.TYPE_RULE[p[0]] || '') + '</td></tr>';
    }).join('');

    const params = '姓名 ' + el.nameMode.selectedOptions[0].textContent +
      ' · 省份/地市 ' + el.geoMode.selectedOptions[0].textContent +
      ' · 序号 ' + (el.seqMode ? el.seqMode.selectedOptions[0].textContent : '字母') +
      ' · 编码 ' + el.encoding.value.toUpperCase() +
      (state.sealOn ? ' · 密钥已口令封存（' + state.sealedCount + ' 条）' : '');

    const html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<title>脱敏审计报告 ' + stamp() + '</title>' +
      '<style>' +
      'body{font:13px/1.6 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#171a21;max-width:900px;margin:32px auto;padding:0 20px}' +
      'h1{font-size:20px;margin:0 0 4px}h2{font-size:14px;margin:26px 0 8px;padding-bottom:6px;border-bottom:1px solid #e5e8ef}' +
      '.meta{color:#5a6373;font-size:12px;margin-bottom:4px}' +
      '.verdict{display:inline-block;padding:6px 14px;border-radius:6px;font-weight:600;margin:14px 0 4px}' +
      '.v-BLOCK{background:#fdeceb;color:#912018}.v-MASKED{background:#fff6e8;color:#b54708}' +
      '.v-SUGGEST{background:#e8eaf3;color:#2c3266}.v-CLEAN{background:#eafaf1;color:#0f7b4f}' +
      'table{width:100%;border-collapse:collapse;margin:6px 0 4px}' +
      'th,td{text-align:left;padding:6px 10px;border-bottom:1px solid #f2f4f7;vertical-align:top;word-break:break-all}' +
      'th{font-size:11.5px;color:#8b93a3;font-weight:600;background:#fafbfd;white-space:nowrap}' +
      'td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}' +
      'td.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;color:#8b93a3}' +
      'tr.hit td{background:#fff}tr.zero td{color:#8b93a3}tr.blk td{color:#912018}tr.err td{color:#b42318}' +
      '.note{font-size:12px;color:#5a6373;background:#fffbeb;border:1px solid #f5e2b3;border-radius:6px;padding:10px 12px;margin-top:22px}' +
      '.foot{margin-top:28px;font-size:11px;color:#8b93a3;border-top:1px solid #e5e8ef;padding-top:10px}' +
      '@media print{body{margin:0;max-width:none}.noprint{display:none}}' +
      '</style></head><body>' +
      '<h1>脱敏审计报告</h1>' +
      '<div class="meta">生成时间：' + nowText() + ' · 工具版本：' + esc(document.querySelector('.ver') ? document.querySelector('.ver').textContent : '') +
      ' · 处理文件 ' + state.items.filter(function (it) { return it.status !== 'skipped'; }).length + ' 个</div>' +
      '<div class="meta">参数：' + esc(params) + '</div>' +
      '<div class="verdict v-' + verdict + '">' + esc(verdict) + ' — ' + esc(vLabel) + '</div>' +
      '<div class="meta">命中敏感项 ' + hits + ' 处 · 映射条目 ' + recs + ' 条 · 出具脱敏件 ' + done.length + ' 个' +
      (blocked.length ? ' · 阻断 ' + blocked.length + ' 个' : '') + (failed.length ? ' · 失败 ' + failed.length + ' 个' : '') + '</div>' +

      '<h2>一、文件清单</h2>' +
      '<table><thead><tr><th style="width:30%">源文件</th><th>脱敏件</th><th>替换</th><th>大小</th><th style="width:22%">脱敏件 SHA-256</th></tr></thead><tbody>' +
      (fileRows.join('') || '<tr><td colspan="5" class="mono">无</td></tr>') + '</tbody></table>' +

      '<h2>二、12 类安全红线命中情况</h2>' +
      '<table><thead><tr><th style="width:44px">编号</th><th>红线类别</th><th>命中</th><th>风险</th><th style="width:40%">处置建议</th></tr></thead><tbody>' +
      catRows + '</tbody></table>' +

      '<h2>三、按信息类型统计</h2>' +
      '<table><thead><tr><th style="width:30%">信息类型</th><th>处数</th><th>脱敏规则</th></tr></thead><tbody>' +
      (typeRows || '<tr><td colspan="3" class="mono">无</td></tr>') + '</tbody></table>' +

      '<div class="note">本报告不含任何原文。原文与脱敏值的对照关系在「映射表 CSV」中，映射表等同于敏感数据，' +
      '须与脱敏文件分开、按最高级别保管。脱敏件的 SHA-256 用于事后核验文件是否被改动。</div>' +
      '<div class="foot">脱敏处理在本机浏览器内完成，全程未联网、未上传。</div>' +
      '</body></html>';
    return html;
  }

  el.btnAudit.addEventListener('click', async function () {
    if (!state.mapper) return;
    const old = el.btnAudit.textContent;
    el.btnAudit.disabled = true;
    el.btnAudit.textContent = '生成中…';
    try {
      const html = await auditHtml(state.mapper);
      saveBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), '脱敏审计报告_' + stamp() + '.html');
    } catch (e) {
      toastErr('审计报告生成失败：' + ((e && e.message) || e));
    } finally {
      el.btnAudit.textContent = old;
      el.btnAudit.disabled = false;
    }
  });

  el.btnAuditCsv.addEventListener('click', function () {
    if (!state.mapper) return;
    saveBlob(csvBlob(auditText(state.mapper)), '脱敏审计报告_' + stamp() + '.csv');
  });

  // ------------------------------------------------------------------ 下载中心
  // v3.6：结果不再默认"打包全部"。每个已脱敏文件一行，带勾选框，
  // 可单个下载，也可勾选若干后「下载所选」；「打包下载」只是批量的一种形式。
  // 没产出脱敏件的文件（按配置未选字段 / 失败 / 阻断）也列出来但不可勾，便于一眼看全。
  function downloadable(it) {
    return it.status === 'done' && !!it.result;
  }

  /** 只对用户有意义的一条格式提示：扩展名变了（.doc/.wps/.rtf → .docx）时说明一下，其余不啰嗦 */
  function dlFormatNote(it) {
    if (!it.result || !it.result.notes || !it.result.notes.length) return '';
    const out = it.result.outName.toLowerCase();
    const src = it.file.name.toLowerCase();
    const srcExt = src.slice(src.lastIndexOf('.'));
    const outExt = out.slice(out.lastIndexOf('.'));
    return srcExt !== outExt ? srcExt.slice(1).toUpperCase() + ' → ' + outExt.slice(1).toUpperCase() : '';
  }

  function renderDlList() {
    const items = state.items.filter(function (it) { return it.status !== 'skipped' && it.status !== 'pending'; });
    el.dlList.innerHTML = '';
    let n = 0;

    items.forEach(function (it) {
      const li = document.createElement('li');
      const ok = downloadable(it);
      if (ok) n += 1;
      li.className = 'item ' + (ok ? 'done' : 'nores ' + it.status);
      li.dataset.id = String(it.id);

      const ck = document.createElement('input');
      ck.type = 'checkbox';
      ck.className = 'ck';
      ck.checked = ok && it.pick !== false;
      ck.disabled = !ok;
      ck.addEventListener('change', function () { it.pick = ck.checked; updateDlBar(); });
      li.appendChild(ck);

      const tag = document.createElement('div');
      tag.className = 'tag';
      tag.textContent = ok ? extLabel(it.result.outName) : extLabel(it.file.name);
      li.appendChild(tag);

      const name = document.createElement('div');
      name.className = 'dl-name';
      const nm = document.createElement('span');
      nm.className = 'n';
      nm.textContent = ok ? it.result.outName : it.file.name;
      nm.title = ok ? it.result.outName : it.label;
      const meta = document.createElement('span');
      meta.className = 'm';
      if (ok) {
        // 0 替换时不能说"未发现敏感信息"——可能是找到了但这份格式脱不了
        const noop = (it.result.notes || []).some(function (n) { return /没有做任何替换/.test(n); });
        meta.textContent = fmtSize(it.result.blob.size) + ' · ' +
          (it.result.hits ? it.result.hits + ' 处替换' : (noop ? '未做任何替换（请勿当作已脱敏）' : '未发现敏感信息')) +
          (dlFormatNote(it) ? ' · ' + dlFormatNote(it) : '');
      } else if (it.status === 'blocked') {
        meta.textContent = '已阻断 · 命中国家秘密标识，不出具脱敏件';
      } else if (it.status === 'error') {
        meta.textContent = '失败 · ' + (it._msg ? it._msg.textContent : '');
      } else {
        meta.textContent = it._msg ? it._msg.textContent : '';
      }
      name.appendChild(nm);
      name.appendChild(meta);
      li.appendChild(name);

      if (ok) {
        const one = document.createElement('button');
        one.type = 'button';
        one.className = 'btn ghost dl-one';
        one.textContent = '下载';
        one.addEventListener('click', function () {
          saveBlob(it.result.blob, it.result.outName);
        });
        li.appendChild(one);
      }

      el.dlList.appendChild(li);
    });

    updateDlBar(n);
    el.resultHint.textContent = items.length
      ? (n + ' 个可下载' + (items.length > n ? ' · ' + (items.length - n) + ' 个无脱敏件' : ''))
      : '';
  }

  function pickedItems() {
    return state.items.filter(function (it) { return downloadable(it) && it.pick !== false; });
  }

  function updateDlBar(count) {
    const total = count != null ? count : state.items.filter(downloadable).length;
    const picked = pickedItems();
    el.btnDlSelected.disabled = total === 0 || picked.length === 0;
    el.btnDlSelected.textContent = total === 0 ? '下载所选'
      : picked.length === 1 ? '下载（1 个文件）'
      : picked.length > 1 ? '下载所选（' + picked.length + ' 个，打包 zip）' : '下载所选';
    el.btnZip.disabled = total === 0;
    el.dlAll.checked = total > 0 && picked.length === total;
    el.dlAll.indeterminate = picked.length > 0 && picked.length < total;
    el.dlHint.textContent = total ? '勾选 1 个直接下载；勾选多个自动打包为 zip' : '';
  }

  el.dlAll.addEventListener('change', function () {
    const on = el.dlAll.checked;
    state.items.forEach(function (it) { if (downloadable(it)) it.pick = on; });
    Array.prototype.forEach.call(el.dlList.querySelectorAll('li.item .ck'), function (ck) { ck.checked = on; });
    updateDlBar();
  });

  // 多个文件 → 一个 zip；单个文件 → 直接下载原文件
  async function downloadPicked() {
    const picked = pickedItems();
    if (!picked.length) return;
    if (picked.length === 1) {
      saveBlob(picked[0].result.blob, picked[0].result.outName);
      return;
    }
    const old = el.btnDlSelected.textContent;
    el.btnDlSelected.disabled = true;
    el.btnDlSelected.textContent = '打包中…';
    try {
      const used = new Set();
      const entries = [];
      for (const it of picked) {
        let name = it.result.outName;
        let n = 1;
        while (used.has(name)) {
          n += 1;
          name = it.result.outName.replace(/(\.[^.]+)$/, '_' + n + '$1');
        }
        used.add(name);
        entries.push({ name: name, data: new Uint8Array(await it.result.blob.arrayBuffer()) });
      }
      const bytes = await DZ.createZip(entries);
      saveBlob(new Blob([bytes], { type: 'application/zip' }), '脱敏结果_' + stamp() + '.zip');
    } catch (e) {
      toastErr('打包失败：' + ((e && e.message) || e));
    } finally {
      el.btnDlSelected.textContent = old;
      updateDlBar();
    }
  }
  el.btnDlSelected.addEventListener('click', downloadPicked);

  // 「打包下载」= 全部可下载文件 + 映射表 + 审计报告，一次拿齐（原 v3.5 行为）
  el.btnZip.addEventListener('click', async function () {
    const done = state.items.filter(downloadable);
    if (!done.length) return;
    const old = el.btnZip.textContent;
    el.btnZip.disabled = true;
    el.btnZip.textContent = '打包中…';
    try {
      const used = new Set();
      const entries = [];
      for (const it of done) {
        let name = it.result.outName;
        let n = 1;
        while (used.has(name)) {
          n += 1;
          name = it.result.outName.replace(/(\.[^.]+)$/, '_' + n + '$1');
        }
        used.add(name);
        entries.push({ name: name, data: new Uint8Array(await it.result.blob.arrayBuffer()) });
      }
      if (state.mapper) {
        if (state.mapper.records.size) {
          entries.push({
            name: '脱敏对应关系表.csv',
            data: new TextEncoder().encode('\uFEFF' + state.mapper.toCSV()),
          });
        }
        entries.push({
          name: '脱敏审计报告.csv',
          data: new TextEncoder().encode('\uFEFF' + auditText(state.mapper)),
        });
      }
      const bytes = await DZ.createZip(entries);
      saveBlob(new Blob([bytes], { type: 'application/zip' }), '脱敏结果_' + stamp() + '.zip');
    } catch (e) {
      toastErr('打包失败：' + ((e && e.message) || e));
    } finally {
      el.btnZip.textContent = old;
      updateDlBar();
    }
  });

  // ------------------------------------------------------------------ 下载
  function auditText(mapper) {
    const s = state.items.filter(function (it) { return it.status === 'done'; }).length;
    return mapper.toAuditCSV({
      encoding: el.encoding.value,
      nameMode: el.nameMode.value,
      geoMode: el.geoMode.value,
      seqMode: el.seqMode ? el.seqMode.value : 'alpha',
      files: s,
      time: nowText(),
    });
  }

  function rulesCSV() {
    const head = ['序号', '红线类别', '信息类型', '风险等级', '识别方式', '脱敏方式', '示例原文', '示例脱敏', '合规依据'];
    const rows = [head];
    DZ.RULE_SPEC.forEach(function (r, i) {
      const cat = DZ.TYPE_CAT[r[0]];
      const catName = cat ? (cat + '.' + (DZ.CATEGORY_MAP.get(cat) || ['', ''])[1]) : '';
      rows.push([i + 1, catName, r[0], DZ.TYPE_LEVEL[r[0]] || '', r[1],
        DZ.TYPE_RULE[r[0]] || '', r[2], r[3], DZ.TYPE_BASIS[r[0]] || '']);
    });
    return rows.map(DZ.toCSVLine).join('\r\n') + '\r\n';
  }

  function exportConfig() {
    const files = state.items.filter(function (it) { return it.profile; });
    if (!files.length) return;
    const data = {
      tool: '脱敏工具 v3.5',
      exportedAt: nowText(),
      nameMode: el.nameMode.value,
      geoMode: el.geoMode.value,
      seqMode: el.seqMode ? el.seqMode.value : 'alpha',
      files: files.map(function (it) {
        return {
          file: it.label,
          kind: it.profile.kind,
          sheets: sheetsOf(it).map(function (s) {
            return {
              sheet: s.name,
              headerRow: s.headerRow,
              fields: s.fields.map(function (f) {
                return {
                  col: f.col,
                  label: f.label,
                  rule: f.type,
                  enabled: !f.removed && f.enabled && f.type !== NO_MASK,
                  confidence: f.confidence,
                  suggested: f.suggested,
                  hits: f.hits,
                };
              }),
            };
          }),
        };
      }),
    };
    saveBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      '字段配置_' + stamp() + '.json');
  }

  el.btnMap.addEventListener('click', function () {
    if (!state.mapper || !state.mapper.records.size) return;
    saveBlob(csvBlob(state.mapper.toCSV()), '脱敏对应关系表_' + stamp() + '.csv');
  });

  el.btnRuleCsv.addEventListener('click', function () {
    saveBlob(csvBlob(rulesCSV()), '脱敏规则对应表.csv');
  });

  // ------------------------------------------------------------------ 规则说明
  (function renderRules() {
    DZ.CATEGORIES.forEach(function (c) {
      const d = document.createElement('div');
      d.className = 'cat-card';
      const no = document.createElement('span');
      no.className = 'no';
      no.textContent = String(c[0]);
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = c[1];
      const lv = document.createElement('span');
      lv.className = 'lv lv-' + c[2];
      lv.textContent = c[2];
      d.appendChild(no);
      d.appendChild(nm);
      d.appendChild(lv);
      el.catGrid.appendChild(d);
    });

    DZ.RULE_SPEC.forEach(function (r) {
      const tr = document.createElement('tr');
      const cat = DZ.TYPE_CAT[r[0]];
      const cells = [
        r[0],
        cat ? String(cat) : '',
        r[1],
        DZ.TYPE_RULE[r[0]] || '',
        r[2] + ' → ' + r[3],
      ];
      cells.forEach(function (v) {
        const td = document.createElement('td');
        td.textContent = v;
        tr.appendChild(td);
      });
      el.rulesBody.appendChild(tr);
    });
  })();

  // ------------------------------------------------------------------ 快速预览
  let quickMapper = null;

  function doPreview() {
    const text = el.quickIn.value;
    if (!text.trim()) {
      el.quickHint.textContent = '先粘一段内容进来';
      el.quickOut.hidden = true;
      return;
    }
    quickMapper = new DZ.Mapper({
      nameMode: el.nameMode.value,
      geoMode: el.geoMode.value,
      seqMode: el.seqMode ? el.seqMode.value : 'alpha',
      salt: el.salt.value,
    });
    quickMapper.setFile('（预览文本）');
    const out = DZ.processText(text, quickMapper);
    el.quickOut.textContent = out;
    el.quickOut.hidden = false;

    const hits = quickMapper.totalHits();
    const types = Array.from(quickMapper.statsByType())
      .map(function (p) { return p[0] + ' ' + p[1]; }).join(' · ');
    el.quickHint.textContent = hits
      ? ('命中 ' + hits + ' 处：' + types + ' → 结论 ' + quickMapper.verdict())
      : '未命中任何红线类型';
  }

  el.btnQuickPreview.addEventListener('click', doPreview);
  el.btnQuickSample.addEventListener('click', function () {
    el.quickIn.value = DZ.SAMPLE_TEXT;
    doPreview();
  });

  // ------------------------------------------------------------------ 启动检查
  if (!DZ.hasCompressionStream()) el.capWarn.hidden = false;
  refreshChrome();
  setStep(1);

  // ------------------------------------------------------------------ 演示模式
  // #demo      载入三份内置样例 → 自动识别 → 自动按建议配置脱敏（全流程演示）
  // #demo=cfg  只到「确认字段」这一步（用于讲解字段可编辑）
  if (location.hash.indexOf('#demo') === 0) {
    const demoCsv = '\uFEFF姓名,手机号,身份证号,开户行,卡号,金额,备注\n' +
      '张三,13812345678,110101199001011234,工商银行,6222020200112345678,12800.50,首贷客户\n' +
      '李四,13900000002,31010119851212345X,建设银行,6217000010001234567,8600.00,二次转化\n' +
      '周敏,13700001234,440301199203078888,招商银行,6225880137778888,3200.00,待跟进\n';
    // 无表头样例：用来演示"列名兜底为第 N 列 + 低置信度 + 未识别到表头"的提示
    const demoNoHead = '张三,13812345678,联系邮箱 zhangsan@example.com\n' +
      '李四,13900000002,浙江省杭州市西湖区文三路 100 号\n' +
      '周敏,13700001234,招商银行城西支行\n';
    const demoFiles = [
      new File([DZ.SAMPLE_TEXT], '示例_客户信息.txt', { type: 'text/plain' }),
      new File([demoCsv], '示例_客户台账.csv', { type: 'text/csv' }),
      new File([demoNoHead], '示例_无表头名单.csv', { type: 'text/csv' }),
      // v3.4：内部标识样例不再阻断，改用国家秘密样例演示硬阻断弹窗
      new File(['机密★6个月\n\n客户名称：苏州云启信息技术有限公司\n姓名：周敏，手机 13700001234\n'],
        '示例_国家秘密阻断.txt', { type: 'text/plain' }),
    ];
    const onlyCfg = location.hash.indexOf('cfg') > 0;
    addFiles(demoFiles);
    setTimeout(async function () {
      await analyze();
      if (!onlyCfg) setTimeout(applyRun, 300);
    }, 80);
  }
})();
