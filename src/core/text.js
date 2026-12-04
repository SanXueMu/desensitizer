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
  const isNode = typeof module === 'object' && module.exports;
  // v4.0.x：地名规则需要 geo-dict（生成物）。浏览器端走 root.DZ（build.js 已内联），
  // Node 端单独 require；geo-dict 缺失时 PLACE 为空集、地名规则静默跳过，不影响其他功能。
  function safeRequire(p) {
    try { return require(p); } catch (e) { return {}; }
  }
  const deps = isNode
    ? Object.assign({}, require('./rules.js'), safeRequire('./geo-dict.js'))
    : (root.DZ = root.DZ || {});
  const mod = factory(deps);
  if (isNode) module.exports = mod;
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
  // v4.0.x：乡镇/街道级地名词表（core/geo-dict.js，生成物）
  const PLACE = deps.PLACE_NAMES || new Set();
  const PLACE_BY_LEN = deps.PLACE_BY_LEN || {};
  const PLACE_LENS = Object.keys(PLACE_BY_LEN).map(Number).sort(function (a, b) { return b - a; });
  // 地名首字集合：快速跳过不可能的地名开头，避免每个字都查词表
  const PLACE_FIRST = (function () {
    const set = new Set();
    PLACE.forEach(function (w) { set.add(w.charAt(0)); });
    return set;
  })();

  // 地名后紧跟的场所通用词（窄表：只收基础设施/公共服务/交通设施，不收"广场/公园/路"这类日常词）
  const PLACE_TAIL = [
    '场站', '停车场', '收费站', '服务区', '加油站', '充电站', '换电站', '变电站', '电站',
    '厂站', '水电站', '网点', '门店', '驿站', '火车站', '高铁站', '汽车站', '客运站', '码头',
    '机场', '物流园', '货运站', '配送中心', '冷库', '基地', '水库', '大坝', '隧道', '水闸',
    '泵站', '枢纽', '检查站', '治超站', '污水处理厂', '自来水厂', '水厂', '电厂', '屠宰场',
    '养殖场', '垃圾处理厂', '卫生院', '敬老院', '养老院', '派出所', '消防站', '气象站',
    '监测站', '基站', '古镇', '古城', '景区',
  ];
  const RE_PLACE_TAIL = new RegExp('(?:' + PLACE_TAIL.slice().sort(function (a, b) { return b.length - a.length; }).join('|') + ')');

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
  // ------------------------------------------------------------------
  // 客户名称替换（v4.0.x 改为 exec 循环）
  // ------------------------------------------------------------------
  // 为什么不用 s.replace(re, fn)：懒惰量词命中到第一个机构后缀就停，
  // 「中国移动通信集团」后面的「贵州有限公司」是第二次独立匹配，一个法人被劈成两个假名。
  // 要把紧邻的后缀段吞进来，就必须能"消费匹配之外的字符"——replace 的回调做不到，
  // 只能手动扫描、按偏移重建字符串。
  const extendOrg = deps.extendOrg || function (n) { return n; };
  const stripLeadVerb = deps.stripLeadVerb || function (n) { return { lead: '', core: n }; };

  function replaceOrg(s, mapper) {
    const re = RULES.org;
    re.lastIndex = 0;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m.index < last) continue;                 // 已被前一次延展消费
      let name = m[1];
      const tail = s.slice(re.lastIndex);
      // 1) 后缀连读延展：吞并紧邻的「名称+后缀」段
      const ext = extendOrg(name, tail);
      let consumed = m[0].length;
      if (ext !== name) {
        name = ext;
        consumed += (ext.length - m[1].length);
      }
      const replacement = orgReplacement(name, m[0], mapper);
      out += s.slice(last, m.index) + replacement;
      last = m.index + consumed;
    }
    return out + s.slice(last);
  }

  // ------------------------------------------------------------------
  // 地名（乡镇/街道级，v4.0.x）
  // ------------------------------------------------------------------
  // 为什么需要：地市规则只到「XX市」；用户真实案例「苏稽廊桥场站」里的「苏稽」是镇名，
  // 脱敏后残留。但全国乡镇名 4 万+，两字名 40% 姓氏开头、29% 方位/数字开头，
  // **裸词表在普通文本里几乎全是误伤**（实测：工业园区/第一/计划/流水…）。
  // 所以匹配必须带上下文，两条路径：
  //   A. 地名 + 行政后缀（苏稽镇 / 苏稽乡 / 苏稽街道）——后缀是强信号
  //   B. 地名 + 场所通用词（苏稽廊桥场站 / 苏稽古镇）——用**逆向最长匹配**找地名边界：
  //      从场所词向前逐字回退，取词表能命中的最长前缀。
  //      「苏稽廊桥场站」：先试「苏稽廊桥」不在词表 → 回退「苏稽」命中 → 只脱「苏稽」。
  // 占位符已把"已脱敏片段"换成 \uE000…\uE001，天然不会被二次匹配。
  const RE_ADMIN_SUFFIX = /^(?:街道|镇|乡|苏木|民族乡|彝族乡|苗族乡|回族乡|白族乡|傣族乡|傈僳族乡|蒙古族乡|藏族乡|满族乡|朝鲜族乡|土家族乡|哈尼族乡|哈萨克族乡|黎族乡|侗族乡|布依族乡|瑶族乡|壮族乡|仫佬族乡|毛南族乡|仡佬族乡|水族乡|纳西族乡|景颇族乡|柯尔克孜族乡|塔吉克族乡|锡伯族乡|乌孜别克族乡|俄罗斯族乡|鄂温克族乡|鄂伦春族乡|赫哲族乡|高山族乡|畲族乡|黎族苗族乡|彝族回族乡|苗族彝族乡|布依族苗族乡|回族彝族乡|苗族侗族乡|侗族苗族乡|土家族苗族乡|哈尼族彝族乡|彝族苗族乡|白族彝族乡|壮族瑶族乡|瑶族苗族乡|苗族瑶族乡|侗族瑶族乡|仡佬族苗族乡|彝族壮族乡|傣族彝族乡|傈僳族彝族乡|回族蒙古族乡|满族蒙古族乡|蒙古族满族乡|锡伯族乌孜别克族乡)/;

  /** 从 i 位置向左（逆向）找最长的词表地名，返回长度；找不到返回 0 */
  function placeLenBefore(s, end) {
    for (let k = 0; k < PLACE_LENS.length; k++) {
      const L = PLACE_LENS[k];
      if (L > end) continue;
      if (PLACE.has(s.slice(end - L, end))) return L;
    }
    return 0;
  }

  /**
   * 在文本中识别并脱敏乡镇/街道级地名。
   * @param {string} s
   * @param {object} mapper
   * @returns {string}
   */
  function maskPlace(s, mapper) {
    if (!PLACE.size || !s) return s;
    let out = '';
    let i = 0;
    while (i < s.length) {
      const ch = s.charAt(i);
      // 快速跳过：当前字不在任何地名首字集合里 → 不可能是地名开头
      if (!PLACE_FIRST.has(ch)) { out += ch; i++; continue; }
      let hit = null;
      // 正向最长匹配：从 i 开始找词表里最长的地名
      for (let k = 0; k < PLACE_LENS.length; k++) {
        const L = PLACE_LENS[k];
        const cand = s.slice(i, i + L);
        if (cand.length !== L) continue;
        if (!PLACE.has(cand)) continue;
        const after = s.slice(i + L);
        // 路径 A：紧跟行政后缀
        const adm = after.match(RE_ADMIN_SUFFIX);
        if (adm) { hit = { name: cand, len: L, how: 'A' }; break; }
        // 路径 B：地名后隔 0-4 字再跟场所词（苏稽|廊桥|场站），中间部分保留
        const tm = after.slice(0, 6).match(RE_PLACE_TAIL);
        // 排除路名：「胜利路派出所」「建设街加油站」里的「胜利/建设」是街道名，
        // 但在文本里它是路名的一部分，脱了会把地址弄错。路名由「地址」规则整段处理。
        if (tm && !/^[路街道巷]/.test(after)) { hit = { name: cand, len: L, how: 'B' }; break; }
      }
      if (!hit) { out += ch; i++; continue; }
      out += mapper.get('地名', hit.name);
      i += hit.len;
    }
    return out;
  }

  /** 单个机构名候选 → 替换文本。返回原串表示不处理。 */
  function orgReplacement(name, raw, mapper) {
    if (ORG_STOP.has(name) || /单位[A-Z0-9]+/.test(name)) return raw;
    // 「周八确认银行」这类：两字都是合法机构名字符，负向字符断言挡不住，
    // 只能靠业务动词词表否决。宁可漏脱一个机构名，也不能把动词短语当机构。
    for (let i = 0; i < ORG_VERB_STOP.length; i++) {
      if (name.indexOf(ORG_VERB_STOP[i]) >= 0) return raw;
    }
    // 「采购钢材-澜州博越电子科技有限公司」→ 只取分隔符右边那段当机构名，
    // 前缀（采购钢材-）原样保留。切完不像机构名就整体不动，避免误伤。
    const sp = splitOrgPrefix(name);
    if (sp.prefix) {
      if (!looksLikeOrg(sp.core)) return raw;
      return sp.prefix + mapper.get('客户名称', sp.core);
    }
    // v4.0.x：动词剥离。「支付中国移动…有限公司电费」→「支付」保留，只脱机构名。
    const sv = stripLeadVerb(name);
    if (sv.lead) return sv.lead + mapper.get('客户名称', sv.core);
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
  }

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
      // v4.0.x 对公账户：锚点优先于 BIN。对公账号（如 1071300001440588）没有统一 BIN，
      // bank 规则认不出；而部分对公账号恰好以 62/4x 开头会被 bank 误当个人卡。
      // 两者掩码方式相同（前4后4），类型统一归「银行卡号」，映射表脱敏规则列标注来源。
      if (on('银行卡号') && RULES.account) {
        s = s.replace(RULES.account, function (m, prefix, num) {
          const compact = num.replace(/[ \-]/g, '');
          if (compact.length < 12 || compact.length > 24) return m;
          const masked = mapper.get('银行卡号', compact, { via: 'account' });
          return prefix + masked;
        });
      }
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
      s = replaceOrg(s, mapper);
    }

    // ---- 地名（乡镇/街道级）：在机构名之后、省市之前 ----
    // 「XX公司苏稽廊桥场站」：机构名先被吃掉，剩下的「苏稽廊桥场站」由地名规则处理。
    // 放在省市之前：省市区县的「市/区」不会干扰地名匹配，且地名假名不会被省市规则二次拆解。
    if (on('地名') && PLACE.size) s = maskPlace(s, mapper);

    // ---- 省份 / 地市（放最后，避免把前面生成的假名再拆开） ----
    // 是否替换由 mapper.geoCity / geoProvince 决定（pipeline 按字段配置设置）
    s = mapper.maskGeo(s);

    const result = restore(s, guarded.saved);
    if (mapper) mapper.currentLoc = prevLoc;   // v4.0：还原位置，避免串到下一次调用
    return result;
  }

  return { processText: processText, protect: protect, restore: restore };
});
