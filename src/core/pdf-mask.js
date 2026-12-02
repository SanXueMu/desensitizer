/**
 * pdf-mask.js —— PDF 原位脱敏的"翻译器"（v3.7）
 *
 * 职责：把一段 PDF 文字里命中的敏感信息，转成**等长掩码**，交给 pdf-redact 写回。
 *
 * 为什么必须等长：
 *   原位改写的排版不动的唯一前提，是替换前后的字符数完全一致。
 *   PDF 是按字符逐个定位绘制的，长度一变，同一行后面的文字会左移/右移，
 *   表格线、对齐全乱。所以这里所有规则都做"逐位替换"：
 *     13812345678      → 138****5678        （11 位 → 11 位）
 *     110101199001011234 → 110101********1234（18 位 → 18 位）
 *     zhangsan@example.com → z*******@example.com（同长）
 *     192.168.1.100    → 192.168.*.***      （同长）
 *
 * 哪些类型能做：
 *   能：手机号 / 身份证 / 银行卡 / 邮箱 / IP / 车牌 / 护照 / 学号工号等"数字字母类"
 *       ——这些字符（0-9 A-Z a-z * @ . -）几乎总在字体子集里。
 * 不能：中文姓名 / 地址 / 单位名称 / 省市
 *       ——字体子集只含本文用到的字，「张三」换成「客户A」时「客」「户」「A」没有字形。
 *       这类保持原文，由调用方列入"需人工处理"清单。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports
      ? { rules: require('./rules.js'), mapper: require('./mapper.js') }
      : { rules: (root.DZ = root.DZ || {}), mapper: root.DZ }
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const rulesMod = deps.rules;
  const RULES = rulesMod.RULES;
  const NOG = rulesMod.NOG;

  /**
   * PDF 原位改写**能处理**的信息类型。
   * 判据：替换所需的字形（数字、字母、* @ . - 等）几乎总在字体子集里。
   * 中文类（姓名/地址/单位/省市）不在其中——子集字体只含本文用过的字，写不回去。
   */
  const MASKABLE_TYPES = ['手机号', '身份证号', '银行卡号', '电子邮箱', 'IP地址', '车牌号', '护照号'];

  /** 某个类型能否在 PDF 里原位脱敏 */
  function canMaskInPlace(type) {
    return MASKABLE_TYPES.indexOf(type) >= 0;
  }

  /** 逐位掩码：保留头部 h 位、尾部 t 位，中间换成 ch */
  function keepMask(s, h, t, ch) {
    ch = ch || '*';
    if (s.length <= h + t) return ch.repeat(s.length);
    return s.slice(0, h) + ch.repeat(s.length - h - t) + s.slice(s.length - t);
  }

  /**
   * 单段文字 → 等长脱敏结果。
   * @param {string} text
   * @param {{types?: string[]|Set<string>}} [opt] 只处理这些类型（null = 全部可做的）
   * @returns {{text:string, hits:Array<{type:string, original:string, masked:string}>}}
   */
  function maskText(text, opt) {
    opt = opt || {};
    const types = opt.types
      ? (opt.types instanceof Set ? opt.types : new Set(opt.types))
      : null;
    const on = function (t) { return !types || types.has(t); };
    const hits = [];
    let s = text;

    const record = function (type, from, to, masked) {
      hits.push({ type: type, original: s.slice(from, to), masked: masked });
      s = s.slice(0, from) + masked + s.slice(to);
      return masked.length - (to - from);
    };

    // 身份证（18 位，末位可为 X）：前 6 后 4 保留
    if (on('身份证号')) {
      s = s.replace(/\b(\d{6})(\d{8})(\d{3}[\dXx])\b/g, function (m, a, b, c) {
        const masked = a + '********' + c;
        hits.push({ type: '身份证号', original: m, masked: masked });
        return masked;
      });
    }

    // 手机号：前 3 后 4
    if (on('手机号')) {
      s = s.replace(/(?<!\d)(1[3-9]\d)(\d{4})(\d{4})(?!\d)/g, function (m, a, b, c) {
        const masked = a + '****' + c;
        hits.push({ type: '手机号', original: m, masked: masked });
        return masked;
      });
    }

    // 银行卡（15-19 位）：保留前 4 后 4
    if (on('银行卡号')) {
      s = s.replace(/\b(\d{4})(\d{7,11})(\d{4})\b/g, function (m, a, b, c) {
        // 排除身份证与手机号的误伤
        if (m.length === 18 && !/X/i.test(m)) return m;
        const masked = a + '*'.repeat(b.length) + c;
        hits.push({ type: '银行卡号', original: m, masked: masked });
        return masked;
      });
    }

    // 邮箱：@ 前的用户名除首字母外全掩，域名保留（等长）
    if (on('电子邮箱')) {
      s = s.replace(/([A-Za-z0-9._%+-]+)(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, function (m, user, dom) {
        const masked = (user.length > 1 ? user.charAt(0) + '*'.repeat(user.length - 1) : '*') + dom;
        hits.push({ type: '电子邮箱', original: m, masked: masked });
        return masked;
      });
    }

    // IPv4：各段等长掩码
    if (on('IP地址')) {
      s = s.replace(/\b(\d{1,3})\.(\d{1,3})(\.\d{1,3})\.(\d{1,3})\b/g, function (m, a, b, c, d) {
        const masked = a + '.' + b + '.' + '*'.repeat(c.length - 1) + '.' + '*'.repeat(d.length);
        hits.push({ type: 'IP地址', original: m, masked: masked });
        return masked;
      });
    }

    // 车牌：前 2 后 1，中间掩（汉字车牌的第一位是省份简称，字体里有，保持）
    if (on('车牌号')) {
      s = s.replace(/([\u4e00-\u9fa5][A-Z])([A-Z0-9]{4,5})/g, function (m, a, b) {
        if (b.length < 4) return m;
        const masked = a + '*'.repeat(b.length - 1) + b.slice(-1);
        hits.push({ type: '车牌号', original: m, masked: masked });
        return masked;
      });
    }

    // 护照：字母开头 + 8 位数字，保留首尾各 2
    if (on('护照号')) {
      s = s.replace(/\b([EGD])(\d{8})\b/g, function (m, a, b) {
        const masked = a + '*'.repeat(6) + b.slice(-2);
        hits.push({ type: '护照号', original: m, masked: masked });
        return masked;
      });
    }

    return { text: s, hits: hits };
  }

  /**
   * 无法原位脱敏的中文类信息（姓名 / 地址 / 单位 / 省市）。
   * 只做"检出"，不改写——用于审计报告里列出"需人工处理"的位置。
   * @returns {Array<{type:string, text:string}>}
   */
  function detectUnmaskable(text) {
    const out = [];
    const push = function (type, m) {
      for (const x of out) if (x.type === type && x.text === m) return;
      out.push({ type: type, text: m });
    };
    if (!text) return out;
    // 姓名：锚定词 + 2-4 汉字
    let m;
    const reName = new RegExp(RULES.name.source, 'g');
    while ((m = reName.exec(text)) !== null) push('姓名', m[3]);
    const reName2 = new RegExp(RULES.name2.source, 'g');
    while ((m = reName2.exec(text)) !== null) push('姓名', m[3]);
    // 单位：机构后缀
    const reOrg = new RegExp(RULES.org.source, 'g');
    while ((m = reOrg.exec(text)) !== null) push('客户名称', m[1] || m[0]);
    // 地址
    const reAddr = new RegExp(RULES.addr.source, 'g');
    while ((m = reAddr.exec(text)) !== null) push('地址', m[3]);
    return out;
  }

  return {
    RULES: RULES,
    maskText: maskText,
    detectUnmaskable: detectUnmaskable,
    keepMask: keepMask,
    MASKABLE_TYPES: MASKABLE_TYPES,
    canMaskInPlace: canMaskInPlace,
  };
});
