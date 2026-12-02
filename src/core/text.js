/**
 * text.js —— 文本脱敏主流程
 *
 * 顺序敏感（与 desensitize.py v2.1.1 的 process() 完全一致）：
 *   国家秘密标识 → 密钥/口令 → 身份证 → 银行卡 → 手机 → IP → 护照 → 邮箱
 *   → 车牌 → 姓名(带冒号) → 姓名(无冒号) → 地址 → 客户名称 → 省份/地市
 *
 * 一步额外能力（v1.0 没有）：**幂等保护**。
 * 处理前先把"已经脱敏过"的片段（星号掩码、客户A/单位B/省份C、[已移除] 标记）
 * 换成占位符，处理完再换回来，因此对同一份文件跑第二遍结果不变。
 * 占位符里刻意带一个空格，好让地址、客户名称这类"贪婪取值"的规则在边界处停下来。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports ? require('./rules.js') : (root.DZ = root.DZ || {})
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const RULES = deps.RULES;
  const NOG = deps.NOG;
  const SECRET_KEYS = deps.SECRET_KEYS;
  const NAME_STOP = deps.NAME_STOP;
  const SURNAMES = deps.SURNAMES;
  const ORG_STOP = deps.ORG_STOP;
  const ORG_TRIGGERS = deps.ORG_TRIGGERS;
  const ORG_VERB_STOP = deps.ORG_VERB_STOP || [];
  // 客户名「前缀剥离」：见 rules.js splitOrgPrefix 注释
  const splitOrgPrefix = deps.splitOrgPrefix || function (n) { return { prefix: '', core: n }; };
  const looksLikeOrg = deps.looksLikeOrg || function () { return true; };
  // 地名保护：name3 只要「姓氏字开头 + 后跟动词」就会命中，
  // 而「苏州确认…」「南京核实…」的地名首字常是姓氏字（苏、南），必须先排掉。
  const CITY_NAMES = deps.CITY_NAMES;
  const ALIAS2PROV = deps.ALIAS2PROV;

  // ------------------------------------------------------------------
  // 幂等保护
  // ------------------------------------------------------------------
  const PH_L = '\uE000';
  const PH_R = '\uE001';
  const RE_PH = new RegExp(PH_L + '([0-9a-z]+) ' + PH_R, 'g');

  // 所有量词都取有界值：无界量词 + 后接必失败的分支会在长数字/长字母串上退化成 O(n²)
  const GUARD = new RegExp(
    '(?:' +
      // 已掩码的邮箱：t***1@example.com
      '[A-Za-z0-9._%+-]\\*{2,8}[A-Za-z0-9]{0,32}@[A-Za-z0-9.-]{0,80}' +
      // 影像/生物识别整列标记
      '|\\[已移除：生物识别\\/影像\\]' +
      // 一致性假名：客户A / 单位AB / 省份C / 地市D（后面不能再接汉字）
      '|(?:客户|单位|省份|地市)[A-Z]{1,3}(?![\\u4e00-\\u9fa5])' +
      // 身份证 / 银行卡 / 手机 的星号掩码
      '|\\d{2,8}\\*{2,8}[\\dXx]{0,8}' +
      // 其余连续的星号（车牌、姓名掩码等）
      '|\\*{4,8}[\\dA-Za-z]?' +
    ')',
    'g'
  );

  function protect(text) {
    const saved = [];
    const out = text.replace(GUARD, function (m) {
      saved.push(m);
      return PH_L + (saved.length - 1).toString(36) + ' ' + PH_R;
    });
    return { text: out, saved: saved };
  }

  function restore(text, saved) {
    if (!saved.length) return text;
    return text.replace(RE_PH, function (m, idx) {
      const v = saved[parseInt(idx, 36)];
      return v == null ? m : v;
    });
  }

  // ------------------------------------------------------------------
  // 主流程
  // ------------------------------------------------------------------

  /**
   * 对一段文本做脱敏，命中记录写入 mapper。
   * @param {string} text
   * @param {object} mapper
   * @param {{noProtect?:boolean, types?:string[]|Set<string>, names?:string[]}} [opt]
   * @returns {string}
   */
  function processText(text, mapper, opt) {
    if (!text) return text;
    opt = opt || {};

    // v4.0：把本次调用的位置传给 mapper，get() 命中时写进该值的 hits，
    // UI 据此展示「这个手机号出现在第 3 页第 12 行」并支持逐处开关。
    // 处理完必须还原，否则同一 mapper 后续处理的段落会串位置。
    const prevLoc = mapper ? mapper.currentLoc : null;
    if (mapper && opt.loc !== undefined) mapper.currentLoc = opt.loc;

    // v3.0：types 为 null 表示"全部类型都跑"；给了数组/Set 就只跑勾选的那些
    const types = opt.types
      ? (opt.types instanceof Set ? opt.types : new Set(opt.types))
      : null;
    const on = function (t) { return !types || types.has(t); };

    // ---- 国家秘密标识：只记录，不阻断（阻断由 pipeline 决定） ----
    if (NOG.classified.test(text)) {
      mapper.classifiedHit = true;
      mapper.record('国家秘密标识', '***（按策略不记录原文）');
    }

    const guarded = opt.noProtect ? { text: text, saved: [] } : protect(text);
    let s = guarded.text;

    // v3.8 值级选择：用户勾掉的具体值要原样保留。
    // 必须先占位保护起来——否则虽然 get() 返回了原文，后续规则（如省份把"贵州"拆出来）
    // 仍会把这段原文再脱一遍，等于勾选无效。
    if (mapper.skipValues && mapper.skipValues.size && !opt.noProtect) {
      const skips = [];
      mapper.skipValues.forEach(function (k) {
        const at = k.indexOf('\u0000');
        if (at >= 0) skips.push(k.slice(at + 1));
      });
      // 长的先保护，避免"贵州电网"先占了"贵州电网有限责任公司"的位置
      skips.sort(function (x, y) { return y.length - x.length; });
      for (const v of skips) {
        if (!v || v.length < 2 || s.indexOf(v) < 0) continue;
        const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        s = s.replace(new RegExp(esc, 'g'), function () {
          guarded.saved.push(v);
          return PH_L + (guarded.saved.length - 1).toString(36) + ' ' + PH_R;
        });
      }
    }

    // ---- 密钥/口令：只替换值，键名保留，原文不入映射表 ----
    const low = s.toLowerCase();
    let hasSecretKey = false;
    for (let i = 0; i < SECRET_KEYS.length; i++) {
      if (low.indexOf(SECRET_KEYS[i]) >= 0) { hasSecretKey = true; break; }
    }
    if (hasSecretKey && on('密钥/口令')) {
      s = s.replace(RULES.secret, function (m, prefix, value) {
        // 逐条上报，让 mapper 在开启封存时能按原文分组记录；
        // 未开启时内部会合并成单条计数，与旧行为一致。
        mapper.bumpSecret(1, value);
        return prefix + '***';
      });
    }

    // ---- 纯数字类 ----
    if (NOG.digit.test(s)) {
      if (on('身份证号')) s = s.replace(RULES.id, function (_m, v) { return mapper.get('身份证号', v); });
      if (on('银行卡号')) s = s.replace(RULES.bank, function (_m, v) { return mapper.get('银行卡号', v); });
      if (on('手机号')) s = s.replace(RULES.phone, function (_m, v) { return mapper.get('手机号', v); });
      if (on('IP地址') && s.indexOf('.') >= 0) {
        s = s.replace(RULES.ip, function (m) { return mapper.get('IP地址', m); });
      }
    }

    // ---- 护照：先做 E/G/D 预筛，避免全表扫描 ----
    if (on('护照号') && (s.indexOf('E') >= 0 || s.indexOf('G') >= 0 || s.indexOf('D') >= 0)) {
      s = s.replace(RULES.passport, function (_m, v) { return mapper.get('护照号', v); });
    }

    // ---- 邮箱 ----
    if (on('电子邮箱') && s.indexOf('@') >= 0) {
      s = s.replace(RULES.email, function (m) { return mapper.get('电子邮箱', m); });
    }

    // ---- 车牌 ----
    if (on('车牌号')) s = s.replace(RULES.plate, function (m) { return mapper.get('车牌号', m); });

    // ---- 姓名（带冒号 / 无冒号） ----
    if (on('姓名')) {
      // v3.6：用户确认的"额外姓名"（文档标题 / 落款里的裸姓名，规则层猜不出、由版式层提示后用户勾选）。
      // 精确替换，按长度降序：若「王海燕」「王海」都在列表里，先替换长的，剩下的「王海」必然是独立的另一个人。
      if (opt.names && opt.names.length) {
        const names = opt.names.slice().sort(function (x, y) { return y.length - x.length; });
        for (let i = 0; i < names.length; i++) {
          const nm = names[i];
          if (!nm || nm.length < 2 || s.indexOf(nm) < 0) continue;
          const esc = nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          s = s.replace(new RegExp(esc, 'g'), function (v) { return mapper.get('姓名', v); });
        }
      }
      s = s.replace(RULES.name, function (m, k, sep, name) {
        if (NAME_STOP.has(name)) return m;
        return k + sep + mapper.get('姓名', name);
      });
      // name2 的第二个捕获组是锚定词与人名之间的空白（v3.3 起允许隔空格），要原样带回去
      s = s.replace(RULES.name2, function (m, k, sep, name) {
        if (NAME_STOP.has(name) || !SURNAMES.has(name.charAt(0))) return m;
        return k + sep + mapper.get('姓名', name);
      });
      // 无锚定词：靠「左边界 + 姓氏 + 紧跟业务动词」收敛，覆盖「周八确认银行卡」这类写法。
      // 顺序必须在客户名称之前，否则「周八」会先被机构名规则连读吃掉。
      s = s.replace(RULES.name3, function (m, lead, name) {
        if (NAME_STOP.has(name) || !SURNAMES.has(name.charAt(0))) return m;
        if (CITY_NAMES && CITY_NAMES.has(name)) return m;
        if (ALIAS2PROV && ALIAS2PROV.has(name)) return m;
        return lead + mapper.get('姓名', name);
      });
    }

    // ---- 地址：截断到市级 ----
    if (on('地址')) {
      s = s.replace(RULES.addr, function (_m, k, sep, addr) {
        return k + sep + mapper.get('地址', addr);
      });
    }

    // ---- 客户名称：先锚定写法，再机构后缀兜底 ----
    let hasOrgTrigger = false;
    for (let i = 0; i < ORG_TRIGGERS.length; i++) {
      if (s.indexOf(ORG_TRIGGERS[i]) >= 0) { hasOrgTrigger = true; break; }
    }
    if (hasOrgTrigger && on('客户名称')) {
      if (NOG.orgKw.test(s)) {
        s = s.replace(RULES.orgKw, function (_m, k, sep, v) {
          return k + sep + mapper.get('客户名称', v);
        });
      }
      s = s.replace(RULES.org, function (m, name) {
        if (ORG_STOP.has(name) || /单位[A-Z]+/.test(name)) return m;
        // 「周八确认银行」这类：两字都是合法机构名字符，负向字符断言挡不住，
        // 只能靠业务动词词表否决。宁可漏脱一个机构名，也不能把动词短语当机构。
        for (let i = 0; i < ORG_VERB_STOP.length; i++) {
          if (name.indexOf(ORG_VERB_STOP[i]) >= 0) return m;
        }
        // 「采购钢材-澜州博越电子科技有限公司」→ 只取分隔符右边那段当机构名，
        // 前缀（采购钢材-）原样保留。切完不像机构名就整体不动，避免误伤。
        const sp = splitOrgPrefix(name);
        if (sp.prefix) {
          if (!looksLikeOrg(sp.core)) return m;
          return sp.prefix + mapper.get('客户名称', sp.core);
        }
        // v4.0：用户手工改写过这个值（如整段识别不准，只指定其中一段要脱）
        // → 只替换他指定的那一段，其余原样保留。
        const ov = mapper.getOverride && mapper.getOverride('客户名称', name);
        if (ov && ov !== name) {
          const at = name.indexOf(ov);
          if (at >= 0) {
            return name.slice(0, at) + mapper.get('客户名称', ov) + name.slice(at + ov.length);
          }
        }
        return mapper.get('客户名称', name);
      });
    }

    // ---- 省份 / 地市（放最后，避免把前面生成的假名再拆开） ----
    // 是否替换由 mapper.geoCity / geoProvince 决定（pipeline 按字段配置设置）
    s = mapper.maskGeo(s);

    const result = restore(s, guarded.saved);
    if (mapper) mapper.currentLoc = prevLoc;   // v4.0：还原位置，避免串到下一次调用
    return result;
  }

  return { processText: processText, protect: protect, restore: restore };
});
