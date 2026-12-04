// UI 状态机探针（Node + 极简 DOM 桩）：验证 v3.6 子标签切换、计数、下载中心逻辑
// 用法：node test/ui-probe.js   （在 dist/脱敏工具v3.4/ 下运行）
'use strict';
// 共享的 UI 测试桩：极简 DOM + 按浏览器 UMD 分支加载 core 到沙箱 DZ，再载 app.js。
// test/ui-probe.js 与审计报告生成脚本共用。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);

// ---------------------------------------------------------------- DOM 桩
// v4.0 保存确认框：默认自动确认，测试里不需要手点。
// 需要断言「取消」行为时把它设 false。
let autoConfirmSave = true;

// 输入弹层（#askOverlay）的桩行为：
//   null（默认）  = 不管，测试里自己找到按钮点击
//   'ok'         = 自动点「确定」（沿用输入框当前值）
//   'cancel'     = 自动点「取消」
//   'reset'      = 自动点「恢复为原值」（有该按钮才点，否则退回取消）
let autoAsk = null;

function mkEl(tag, id) {
  const e = {
    tagName: tag.toUpperCase(), id, children: [], _cls: new Set(), dataset: {}, hidden: false,
    disabled: false, textContent: '', value: '', checked: false, indeterminate: false,
    title: '', style: {}, parentNode: null, _l: {}, scrollTop: 0, scrollLeft: 0,
    classList: {
      add: (...c) => c.forEach(x => e._cls.add(x)),
      remove: (...c) => c.forEach(x => e._cls.delete(x)),
      toggle: (c, on) => { if (on === undefined) on = !e._cls.has(c); on ? e._cls.add(c) : e._cls.delete(c); return on; },
      contains: c => e._cls.has(c),
    },
    appendChild(c) {
      e.children.push(c); c.parentNode = e;
      // 动态创建的元素（如 askOverlay）也要能被 getElementById 找到，
      // 否则连续打开两次弹层时，第二次拿到的仍是旧引用（或 null）。
      if (c && c.id) byId[c.id] = c;
      // v4.0：保存确认框（#saveOverlay）挂到 body 时，桩里自动点「保存」，
      // 模拟真实用户确认。否则 saveBlob 返回的 Promise 永远挂着，测试卡死。
      if (e === body && c && c.id === 'saveOverlay' && autoConfirmSave) {
        setImmediate(() => {
          const ok = findAll(c, '.save-ok')[0];
          if (ok) ok.click();
        });
      }
      // 输入弹层：按 autoAsk 自动操作，避免测试里 Promise 永远挂着
      if (e === body && c && c.id === 'askOverlay' && autoAsk) {
        setImmediate(() => {
          let btn = null;
          if (autoAsk === 'ok') btn = findAll(c, '.ask-btn-primary')[0];
          else if (autoAsk === 'reset') btn = findAll(c, '.ask-btn-reset')[0];
          else btn = findAll(c, '.ask-btn-ghost')[0];
          if (!btn) btn = findAll(c, '.ask-btn-ghost')[0];
          if (btn) btn.click();
        });
      }
      return c;
    },
    get selectedOptions() { return [{ textContent: '假名' }]; },
    remove() {
      if (e.parentNode) e.parentNode.children = e.parentNode.children.filter(x => x !== e);
      // 注销：移除后 getElementById 不能再返回它（弹层关闭后的正确语义）
      if (e.id && byId[e.id] === e) delete byId[e.id];
    },
    replaceWith(n) { const p = e.parentNode; if (p) { const i = p.children.indexOf(e); p.children[i] = n; n.parentNode = p; } },
    addEventListener(t, f) { e._l[t] = f; },
    click() { e._l.click && e._l.click({ preventDefault() {}, stopPropagation() {}, target: e }); },
    querySelector(sel) { return findAll(e, sel)[0] || null; },
    querySelectorAll(sel) { return findAll(e, sel); },
    closest(sel) { let n = e; while (n) { if (match(n, sel)) return n; n = n.parentNode; } return null; },
    setAttribute() {}, getAttribute() { return null; }, focus() {}, scrollIntoView() {},
    // input.select() / setSelectionRange()：askText 打开时自动全选，桩里空实现即可
    select() {}, setSelectionRange() {}, setRangeText() {},
  };
  Object.defineProperty(e, 'className', {
    get() { return [...e._cls].join(' '); },
    set(v) { e._cls = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  Object.defineProperty(e, 'firstChild', { get() { return e.children[0] || null; } });
  Object.defineProperty(e, 'innerHTML', { get() { return ''; }, set(v) { if (v === '') e.children = []; } });
  Object.defineProperty(e, 'textContent', {
    // 真实 DOM 的 textContent 是"自身文本 + 所有子孙文本"，
    // 桩必须一致，否则「父元素里追加了子元素」在测试里看不出来。
    get() {
      // 有子元素时= 自身文本 + 各子元素文本（真实 DOM 语义；
      // 且 appendChild 不会清掉先前设置的 _text）
      const kids = e.children.map(function (c) { return c.textContent; }).join('');
      return (e._text != null ? e._text : '') + kids;
    },
    set(v) { e._text = String(v); e.children = []; },
  });
  return e;
}
function match(e, sel) {
  sel = sel.trim();
  // 支持 .cls[data-x="v"] 形式：先拆出属性条件
  const attr = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(sel);
  if (attr) {
    const key = attr[1];
    const want = attr[2];
    const base = sel.slice(0, attr.index);
    const actual = key === 'data-id' ? e.dataset.id : (key.startsWith('data-') ? e.dataset[key.slice(5)] : e[key]);
    if (actual === undefined) return false;
    if (want !== undefined && String(actual) !== want) return false;
    if (!base) return true;
    return match(e, base);
  }
  if (sel.startsWith('#')) return e.id === sel.slice(1);
  if (sel.startsWith('.')) return e._cls.has(sel.slice(1));
  const m = /^([\w-]+)?(?:\.([\w-]+))?$/.exec(sel);
  if (m) return (!m[1] || e.tagName === m[1].toUpperCase()) && (!m[2] || e._cls.has(m[2]));
  const m2 = /^(\w+)\.(\w+)$/.exec(sel);
  if (m2) return e.tagName === m2[1].toUpperCase() && e._cls.has(m2[2]);
  return false;
}
function findAll(root, sel) {
  const out = [];
  (function walk(n) { for (const c of n.children) { if (match(c, sel)) out.push(c); walk(c); } })(root);
  return out;
}

const byId = {};
const body = mkEl('body', '');
for (const id of ids) {
  const tag = (new RegExp('<(\\w+)[^>]*\\sid="' + id + '"')).exec(html)?.[1] || 'div';
  const e = mkEl(tag, id);
  // v4.0.x：按 index.html 的 hidden 属性初始化——桩原来默认 false，
  // 导致「初始应隐藏」的元素在桩里一律可见，新加的断言会假失败。
  if (new RegExp('<(\\w+)[^>]*\\sid="' + id + '"[^>]*\\shidden(?:[\\s=>])').test(html)) e.hidden = true;
  // v4.0.x：<select> 的默认值取第一个 <option> 的 value（真实浏览器行为），桩原来恒为空串
  if (tag === 'select') {
    const blk = new RegExp('<select[^>]*\\sid="' + id + '"[\\s\\S]*?</select>').exec(html);
    const first = blk && /<option value="([^"]*)"/.exec(blk[0]);
    if (first) e.value = first[1];
  }
  byId[id] = e;
  body.appendChild(e);
}
const subtabs = byId.subtabs;
for (const k of ['files', 'fields', 'result', 'rules']) {
  const b = mkEl('button', ''); b.className = 'subtab'; b.dataset.sub = k; subtabs.appendChild(b);
}
const rulesBody = mkEl('tbody', ''); byId.rulesBody = rulesBody;

// ---------------------------------------------------------------- 全局
class FFile {
  constructor(parts, name, opts) {
    this.name = name; this.type = (opts && opts.type) || '';
    this._p = typeof parts[0] === 'string' ? new TextEncoder().encode(parts[0]) : parts[0];
    this.size = this._p.byteLength; this.lastModified = 1;
  }
  slice() { return this; }
  arrayBuffer() { return Promise.resolve(this._p.buffer.slice(this._p.byteOffset, this._p.byteOffset + this._p.byteLength)); }
}
class FBlob {
  constructor(parts, opts) {
    this._parts = parts.map(x => typeof x === 'string' ? new TextEncoder().encode(x) : x);
    this.type = (opts && opts.type) || '';
    this.size = this._parts.reduce((a, x) => a + x.byteLength, 0);
  }
  arrayBuffer() {
    const out = new Uint8Array(this.size); let o = 0;
    for (const p of this._parts) { out.set(p, o); o += p.byteLength; }
    return Promise.resolve(out.buffer);
  }
  text() { return this.arrayBuffer().then(ab => new TextDecoder().decode(ab)); }
  stream() {
    const parts = this._parts; let i = 0;
    return new ReadableStream({ pull(c) { if (i < parts.length) { const p = parts[i++]; c.enqueue(p.slice()); } else c.close(); } });
  }
}
const downloads = [];
global.window = { crypto: globalThis.crypto, scrollTo() {}, addEventListener() {} };
global.document = {
  getElementById: id => byId[id] || null,
  createElement: t => mkEl(t, ''),
  querySelector: s => (/#rulesTable tbody/.test(s) ? rulesBody : null),
  querySelectorAll: () => [], body,
  // v4.0 保存确认框用 document 级 keydown 监听（Esc 取消 / Enter 确认），
  // 桩里必须提供，否则 saveBlob 抛 TypeError 让整条下载链路中断。
  addEventListener() {}, removeEventListener() {},
};
global.location = { hash: '' };
global.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
// 拦截下载：a.click 触发时记录文件名
const anchorClick = function () { downloads.push(this.download); };
global.document.createElement = t => {
  const e = mkEl(t, '');
  if (t === 'a') e.click = anchorClick;
  return e;
};
global.setTimeout = setTimeout; global.clearTimeout = clearTimeout;
global.alert = () => {};
global.File = FFile; global.Blob = FBlob;
global.TextEncoder = TextEncoder; global.TextDecoder = TextDecoder;

// 按浏览器分支加载 core：各模块把自己的导出挂到同一个 root.DZ（沙箱 globalThis.DZ）上，
// 与 index.html 的 <script> 顺序一致；这样 window.DZ 与真实页面完全相同
const CTX = {
  window: global.window, document: global.document, location: global.location, console,
  setTimeout, clearTimeout, setInterval, clearInterval, File: FFile, Blob: FBlob,
  TextEncoder, TextDecoder, URL: global.URL, alert: global.alert,
  Object, Array, Set, Map, Promise, Math, Date, JSON, String, Number, Error, RegExp, Uint8Array,
  ArrayBuffer, DataView, crypto: globalThis.crypto, CompressionStream: globalThis.CompressionStream,
  DecompressionStream: globalThis.DecompressionStream,
  Response: globalThis.Response, ReadableStream: globalThis.ReadableStream,
};
// UMD 用 typeof module 判断分支；这里不提供 module，走浏览器分支，root 用 globalThis（沙箱里的 globalThis）
vm.createContext(CTX);
// 沙箱里的 globalThis 就是沙箱全局对象；app.js 用 window.DZ，core 用 root.DZ（root=globalThis），二者必须同一对象
vm.runInContext('var DZ = window.DZ;', CTX);
for (const f of ['rules', 'geo-dict', 'mapper', 'text', 'table', 'zip', 'xlsx', 'docx', 'doc', 'sniff', 'pdf', 'pdf-redact', 'pdf-mask', 'pdf-cover', 'profile', 'pipeline', 'restore', 'secretbox']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'core', f + '.js'), 'utf8'), CTX, { filename: 'core/' + f + '.js' });
}
vm.runInContext('window.DZ = DZ;', CTX);
const code = fs.readFileSync(path.join(ROOT, 'assets/app.js'), 'utf8');
vm.runInContext(code, CTX, { filename: 'assets/app.js' });
// v4.0.x：还原面板也加载进来（restore-zip-ui 探针需要；app.js 探针不受影响——两者解耦）
if (fs.existsSync(path.join(ROOT, 'assets/restore-ui.js'))) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'assets/restore-ui.js'), 'utf8'), CTX, { filename: 'assets/restore-ui.js' });
}

// 事件委托：子标签的 click 监听在父元素 subtabs 上，桩不支持冒泡，直接调父监听器
function clickSub(name) { const b = subtabs.children.find(x => x.dataset.sub === name); subtabs._l.click({ target: b }); }



// 下载拦截：saveBlob → URL.createObjectURL → a.click。这里把 blob 存表，a.click 时按 href 取回。
const blobStore = new Map(); let blobSeq = 0;
global.URL.createObjectURL = (b) => { const k = 'blob:' + (++blobSeq); blobStore.set(k, b); return k; };
/** 设置 a.click 时的回调：fn(filename, blob) */
let downloadHook = null;
function onDownload(fn) { downloadHook = fn; }
// 只包一次 createElement；钩子可随时替换
(function wrapCreateElement() {
  const dc = CTX.document.createElement;
  CTX.document.createElement = (t) => {
    const e = dc(t);
    if (t === 'a') {
      let href = '';
      Object.defineProperty(e, 'href', { set(v) { href = v; }, get() { return href; } });
      e.click = function () { if (downloadHook) downloadHook(this.download, blobStore.get(href)); };
    }
    return e;
  };
})();
// 默认钩子：只记录文件名（ui-probe 用）；需要落盘时再 onDownload 覆盖
onDownload(function (name) { downloads.push(name); });
module.exports = {
  CTX, byId, subtabs, downloads, FFile, FBlob, clickSub, ROOT, vm, onDownload,
  // 输入弹层控制：setAsk('ok'|'cancel'|'reset'|null)
  setAsk: function (v) { autoAsk = v; },
};
