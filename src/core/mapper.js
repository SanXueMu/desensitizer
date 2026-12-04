/**
 * mapper.js —— 一致性假名映射器 + 审计汇总
 *
 * 职责三件：
 *   1. 同一原文在整个批次内始终映射到同一脱敏值（跨文件一致）；
 *   2. 逐条记账：类型、红线类别、风险等级、出现次数、出现在哪些文件；
 *   3. 输出映射表 CSV 与 12 类红线审计报告 CSV，并给出总体结论。
 *
 * 密钥/口令、国家秘密标识按策略只记录类型与次数，不记录原文，避免映射表本身变成泄密源。
 */
(function (root, factory) {
  const mod = factory(
    typeof module === 'object' && module.exports ? require('./rules.js') : (root.DZ = root.DZ || {})
  );
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else Object.assign(root.DZ, mod);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const TYPE_RULE = deps.TYPE_RULE;
  const TYPE_CAT = deps.TYPE_CAT;
  const TYPE_LEVEL = deps.TYPE_LEVEL;
  const CATEGORIES = deps.CATEGORIES;
  const CATEGORY_MAP = deps.CATEGORY_MAP;
  const LEVEL_ADVICE = deps.LEVEL_ADVICE;
  const REGION_OF = deps.REGION_OF;
  const ALIAS2PROV = deps.ALIAS2PROV;
  const RE_PROV = deps.RE_PROV;
  const RE_CITY = deps.RE_CITY;
  const PROV_FIRST_CHARS = deps.PROV_FIRST_CHARS;
  const RE_PROV_FIRST = (function () {
    const chars = [];
    PROV_FIRST_CHARS.forEach(function (c) { chars.push(c); });
    return new RegExp('[' + chars.join('') + ']');
  })();

  const SEP = '\u0000';
  const FILE_JOIN = ' | ';

  /** 1 -> A, 26 -> Z, 27 -> AA */
  function alphaSeq(n) {
    let s = '';
    while (n > 0) {
      const r = (n - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  /** alphaSeq 的逆运算：'A'→1, 'AB'→28；非字母返回 0 */
  function alphaNum(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 65 || c > 90) return 0;
      n = n * 26 + (c - 64);
    }
    return n;
  }

  /**
   * 从假名里解出序号：「单位AB」→28、「单位7」→7、「客户A」→1。
   * 类型前缀（客户/单位/省份/地市/地名）之后的部分是序号；解不出返回 0。
   */
  function seqOf(typeName, masked) {
    const s = String(masked == null ? '' : masked);
    const PREFIX = { '姓名': '客户', '客户名称': '单位', '省份': '省份', '地市': '地市', '地名': '地名' };
    const p = PREFIX[typeName];
    if (!p || s.indexOf(p) !== 0) return 0;
    const tail = s.slice(p.length);
    if (/^\d+$/.test(tail)) return parseInt(tail, 10);
    const a = alphaNum(tail);
    return a > 0 ? a : 0;
  }

  // ------------------------------------------------------------------
  // 同步 SHA-256（hash 模式用，避开 WebCrypto 的异步 API）
  // ------------------------------------------------------------------
  const SHA_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function sha256Hex(str) {
    const bytes = new TextEncoder().encode(str);
    const bitLen = bytes.length * 8;
    const withPad = new Uint8Array(((((bytes.length + 9) >> 6) + 1) << 6));
    withPad.set(bytes);
    withPad[bytes.length] = 0x80;
    const dv = new DataView(withPad.buffer);
    dv.setUint32(withPad.length - 4, bitLen >>> 0, false);
    dv.setUint32(withPad.length - 8, Math.floor(bitLen / 0x100000000), false);

    const H = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const W = new Uint32Array(64);
    for (let off = 0; off < withPad.length; off += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const a = W[i - 15];
        const b = W[i - 2];
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + SHA_K[i] + W[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e;
        e = (d + t1) >>> 0;
        d = c; c = b; b = a;
        a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return Array.from(H).map(function (x) { return x.toString(16).padStart(8, '0'); }).join('');
  }

  // ------------------------------------------------------------------
  // Mapper
  // ------------------------------------------------------------------

  class Mapper {
    /**
     * @param {{nameMode?:'fake'|'mask'|'hash', geoMode?:'fake'|'region'|'mask', salt?:string}} [opts]
     */
    constructor(opts) {
    // v3.8：值级脱敏选择。用户可以在确认页勾掉某个具体值（如"这家客户名称不用脱"），
    // 这里记 "类型\u0000原文" 的集合，get() 命中时直接返回原文、不生成假名。
    this.skipValues = new Set();
    // v4.0：逐处跳过。key = type\0original\0序号，序号 = 该值第几次出现（0 基）。
    // 与 skipValues 的区别：skipValues 作用于整个值（所有出现都保留），
    // skipHits 只作用于某一次出现，用于「同一手机号只脱其中两处」这类需求。
    this.skipHits = new Set();
    // v4.0：按位置改写——同一原文在不同位置可以脱成不同结果。
    // key = type\0original\0序号，value = { replacement, masked }
    this.hitOverrides = new Map();
    // v4.0：记录当前 processText 正在处理的位置（由 pipeline 每段设置），
    // get() 命中时写进 hit。null 表示不记录位置（纯文本拼接等无坐标场景）。
    this.currentLoc = null;
    // v4.0：用户手工改写识别出的值。
    // 识别不可能百分百准（如「采购钢材-澜州博越电子科技有限公司」整体被吃成客户名），
    // 允许用户在确认页把「原文」改成他要脱敏的那一段。
    // key(type\0original) -> 改写后的文本；get() 命中时按改写文本生成假名，
    // 映射表里"原文"列仍记原始识别值，「脱敏后」列记改写值生成的假名，
    // 并在 note 里标注"已手工改写"，审计才不会自相矛盾。
    this.overrideValues = new Map();
    // 反向索引 key(type\0replacement) -> original，见 setOverride 注释
    this.overrideTargets = new Map();
      opts = opts || {};
      this.nameMode = opts.nameMode || 'fake';
      this.geoMode = opts.geoMode || 'fake';
      this.salt = opts.salt || '';
      // v4.0.x：一致性假名的序号格式。'alpha' = 客户A/客户B（默认，与历史版本一致）；
      // 'num' = 客户1/客户2。四类假名（姓名/单位/省份/地市/地名）统一生效。
      this.seqMode = opts.seqMode === 'num' ? 'num' : 'alpha';

      /** key(type\0original) -> record */
      this.records = new Map();
      /** 每种类型已分配的序号，用于 O(1) 生成下一个假名 */
      this.seq = Object.create(null);
      this.currentFile = '';
      this.classifiedHit = false;
      this.secretHits = 0;
      /**
       * 是否保留密钥/口令原文（默认否）。
       * 开启后密钥不再合并成一条计数记录，而是按原文分组逐条记，
       * 供 secretbox 加密写进映射表；不开启时行为与 v3.1 完全一致。
       */
      this.sealSecret = !!opts.sealSecret;
      /** 省份/地市是否参与替换（v3.0 起可由字段配置关闭） */
      this.geoCity = true;
      this.geoProvince = true;
    }

    /** @param {{city?:boolean, province?:boolean}} o */
    setGeo(o) {
      if (!o) { this.geoCity = true; this.geoProvince = true; return this; }
      if (o.city !== undefined) this.geoCity = !!o.city;
      if (o.province !== undefined) this.geoProvince = !!o.province;
      return this;
    }

    /**
     * v4.0.x：沿用历史映射表（用户决策 5a/5b/5c/5d）。
     *
     * 5a 已有值复用：历史表里的「原文→假名」直接写入 records，本批同一原文命中时 get()
     *    走 rec 分支返回历史假名，不重新分配。
     * 5b 新值接续：历史假名里的最大序号作为起点（单位A/单位B 之后新值是单位C，不撞号）。
     * 5c 全量导出：records 里既有历史也有新增，toCSV() 自然输出全量，一张表还原所有批次。
     * 5d 界面提示：返回 imported 数，UI 显示「已沿用历史映射 N 条」。
     *
     * 只导入一致性假名类（姓名/客户名称/省份/地市/地名）：身份证/手机号等是确定性掩码，
     * 同一原文永远得到同一结果，无需导入；密钥类原文不可逆，导了也没用。
     *
     * @param {Array<{type:string, original:string, masked:string}>} entries parseMappingCSV().entries
     * @param {{nameMode?:string, geoMode?:string, seqMode?:string}} [meta] 映射表记录的模式
     * @returns {{imported:number, reused:number, maxSeq:Object, error?:string, conflicts?:string[]}}
     */
    importMappings(entries, meta) {
      const self = this;
      const IMPORTABLE = { '姓名': 1, '客户名称': 1, '省份': 1, '地市': 1, '地名': 1 };
      const out = { imported: 0, reused: 0, maxSeq: Object.create(null), conflicts: [] };

      // 1) 模式校验：历史表记录的模式必须与当前一致（老表无 meta 则跳过校验）
      if (meta && (meta.nameMode || meta.geoMode || meta.seqMode)) {
        const cur = { nameMode: this.nameMode, geoMode: this.geoMode, seqMode: this.seqMode };
        const hist = {};
        if (meta.nameMode) hist.nameMode = meta.nameMode;
        if (meta.geoMode) hist.geoMode = meta.geoMode;
        if (meta.seqMode) hist.seqMode = meta.seqMode;
        const diff = Object.keys(hist).filter(function (k) { return hist[k] !== cur[k]; });
        if (diff.length) {
          out.error = '映射表模式与当前不一致：' + diff.map(function (k) {
            return ({ nameMode: '姓名', geoMode: '归属地', seqMode: '序号' })[k] + '（历史=' + hist[k] + '，当前=' + cur[k] + '）';
          }).join('、') + '。请先切换为相同模式再沿用。';
          return out;
        }
      }

      // 2) 写入 records，同时统计各类型已用的最大序号
      entries.forEach(function (e) {
        if (!e || !IMPORTABLE[e.type]) return;
        const orig = String(e.original || '').trim();
        const mk = String(e.masked || '').trim();
        if (!orig || !mk) return;
        const k = Mapper.key(e.type, orig);
        if (self.records.has(k)) { out.reused++; return; }
        const n = seqOf(e.type, mk);
        if (n && n > (out.maxSeq[e.type] || 0)) out.maxSeq[e.type] = n;
        self.records.set(k, {
          type: e.type, original: orig, masked: mk, count: 0,
          rule: TYPE_RULE[e.type] || '', cat: TYPE_CAT[e.type] || 0,
          level: TYPE_LEVEL[e.type] || '', files: [], hits: [],
          actualOriginal: orig, note: '沿用历史映射', fromImport: true,
        });
        out.imported++;
      });

      // 3) 序号接续：this.seq[type] 从历史最大值起步
      Object.keys(out.maxSeq).forEach(function (t) {
        if (out.maxSeq[t] > (self.seq[t] || 0)) self.seq[t] = out.maxSeq[t];
      });
      return out;
    }

    static key(type, original) { return type + SEP + original; }

    /** 切换当前处理的文件（映射表与审计报告据此写"源文件路径"） */
    setFile(label) { this.currentFile = label || ''; }

    _touch(rec) {
      rec.count += 1;
      const f = this.currentFile;
      if (f && rec.files.indexOf(f) < 0) rec.files.push(f);
      // 位置级改写先建了 rec、把 masked 留空占位（为了不预占序号），
      // 该原文第一次走到默认路径时才真正分配整值假名。
      if (rec.masked == null || rec.masked === '') {
        rec.masked = this.build(rec.type, rec.original);
      }
      return rec.masked;
    }

    /**
     * 记录一次命中位置（v4.0）。
     *
     * 为什么需要：用户要求「看到每个具体值出现在哪（PDF 第几页 / Excel 哪个单元格 /
     * Word 第几段 / TXT 第几行），并能**逐处**决定脱不脱」。
     * 同一个手机号可能出现 3 次，用户可能只想脱其中 2 处——只按「值」跳过做不到，
     * 必须精确到「第几次出现」。所以每次 get() 命中都追加一条 hit。
     *
     * @param {object} rec 记录
     * @param {object|string} loc 位置描述（由调用方按格式给出）
     * @returns {number} 本次命中的序号（0 基，即 rec.hits 下标）
     */
    _hit(rec, loc) {
      if (!rec.hits) rec.hits = [];
      const idx = rec.hits.length;
      if (loc) {
        rec.hits.push({
          // 位置统一存成字符串，UI 直接展示；结构化字段保留以便将来跳转
          label: typeof loc === 'string' ? loc : (loc.label || ''),
          page: loc && typeof loc === 'object' ? loc.page : undefined,
          row: loc && typeof loc === 'object' ? loc.row : undefined,
          col: loc && typeof loc === 'object' ? loc.col : undefined,
          cell: loc && typeof loc === 'object' ? loc.cell : undefined,
          file: this.currentFile || '',
          off: !!(loc && typeof loc === 'object' && loc.off),
        });
      } else {
        rec.hits.push({ label: '', file: this.currentFile || '', off: false });
      }
      return idx;
    }

    /**
     * 标记某类型下的某个具体值"不脱敏"（值级选择，v3.8）。
     * 命中后 get() 原样返回，映射表也不记录。
     */
    skipValue(typeName, original) {
      this.skipValues.add(Mapper.key(typeName, original));
      return this;
    }

    /** 某具体值是否已被用户勾掉 */
    isSkipped(typeName, original) {
      return this.skipValues.has(Mapper.key(typeName, original));
    }

    /**
     * 逐处跳过（v4.0）：把某值第 n 次出现单独设为"保留原文"。
     *
     * key 用 type\0original\0序号。序号由 mapper 内部按出现顺序自增，
     * 与 rec.hits 的下标一致——UI 展示的就是这个顺序，所见即所控。
     *
     * @param {string} typeName
     * @param {string} original
     * @param {number} idx 第几次出现（0 基）
     */
    skipHit(typeName, original, idx) {
      this.skipHits.add(Mapper.key(typeName, original) + '\u0000' + idx);
      return this;
    }

    /** 取消逐处跳过 */
    unskipHit(typeName, original, idx) {
      this.skipHits.delete(Mapper.key(typeName, original) + '\u0000' + idx);
      return this;
    }

    /**
     * v4.0：按位置改写——同一识别值，第 n 次出现单独脱成别的东西。
     *
     * 场景：D4 和 D7 是同一家公司名，但用户希望它们脱成不同的结果
     * （或者只脱其中某一段）。整值 override 做不到，必须精确到"第几次出现"。
     *
     * @param {string} typeName
     * @param {string} original 识别出的原始值
     * @param {number} idx 第几次出现（0 基，与 rec.hits 下标一致）
     * @param {string} replacement 这一处真正要替换的文本（可为 original 的子串）
     * @param {string} masked 这一处的假名
     */
    setHitOverride(typeName, original, idx, replacement, masked) {
      const k = Mapper.key(typeName, original) + '\u0000' + idx;
      const rep = String(replacement == null ? '' : replacement);
      // masked 省略时 = "只改脱敏范围，假名照常自动生成"
      const mk = masked == null ? null : String(masked);
      if (!rep) { this.hitOverrides.delete(k); return this; }
      this.hitOverrides.set(k, { replacement: rep, masked: mk });
      return this;
    }

    /** 取消某位置的改写 */
    clearHitOverride(typeName, original, idx) {
      this.hitOverrides.delete(Mapper.key(typeName, original) + '\u0000' + idx);
      return this;
    }

    /**
     * 记录「还没有建立 rec 时」某个原文已经出现过几次。
     * 只在第一处命中（rec 尚未创建）时用到，保证序号不断档。
     */
    _pendingHitSeq(typeName, original) {
      if (!this._pendingSeen) this._pendingSeen = new Map();
      const k = Mapper.key(typeName, original);
      const n = this._pendingSeen.get(k) || 0;
      this._pendingSeen.set(k, n + 1);
      return n;
    }

    /** 某值第 n 次出现是否被逐处跳过 */
    isHitSkipped(typeName, original, idx) {
      return this.skipHits.has(Mapper.key(typeName, original) + '\u0000' + idx);
    }

    /**
     * 用户手工改写某个识别值（v4.0）。
     * 场景：识别出「采购钢材-澜州博越电子科技有限公司」整段是客户名，
     *   用户只想脱敏「澜州博越电子科技有限公司」。
     * 语义：把识别值 original 的脱敏**结果**，改为作用于 replacement 这段文本上。
     *   即：文件里出现的 replacement 会被替换成假名，而 original 剩下部分原样保留。
     * @param {string} typeName 类型
     * @param {string} original 识别出的原始值
     * @param {string} replacement 用户指定的"真正要脱敏的那一段"
     */
    setOverride(typeName, original, replacement) {
      const k = Mapper.key(typeName, original);
      const v = String(replacement == null ? '' : replacement).trim();
      if (!v || v === original) {
        this.overrideValues.delete(k);
        this.overrideTargets.delete(Mapper.key(typeName, v));
      } else {
        this.overrideValues.set(k, v);
        // 记录已经存在时（同一原文先出现过再被改），同步更新"真正替换的文本"
        const rec = this.records.get(k);
        if (rec) rec.actualOriginal = v;
        // 反向索引：文本里出现 replacement 时，用 original 那条记录生成/复用假名，
        // 保证同一实体在整份文件里假名一致，映射表也只有一条。
        this.overrideTargets.set(Mapper.key(typeName, v), original);
      }
      return this;
    }

    /** 取某值的改写文本；没有改写返回 null */
    getOverride(typeName, original) {
      const v = this.overrideValues.get(Mapper.key(typeName, original));
      return v == null ? null : v;
    }

    /**
     * 为"位置级只脱某一段"生成**这一处专属**的假名。
     * 不能复用整值假名：同一原文的多处改写必须各不相同，否则
     *   - 产物里出现重复假名，用户分不清哪处是哪处；
     *   - 还原时按假名反查会串行。
     * 策略：从该类型的基础假名开始，逐个递增（单位A/单位B/…），跳过已被占用的。
     */
    _buildForHit(typeName, segment, original, hitIdx) {
      // 位置级改写沿用**该值的统一假名**（如 单位C），不另起标记。
      // 用户不需要区分哪一处：
      //   - 脱敏后各处的假名与整值一致，看着统一；
      //   - 还原靠映射表里"产出文本→原文"这条精确对应（hitPairs），
      //     不依赖假名本身带序号。
      // 若该值还没分配整值假名（本处是文件里唯一的出现），
      // 就按该类型的下一个序号分配，并记住这个结果，后续整值路径复用。
      const k = Mapper.key(typeName, original);
      const rec0 = this.records.get(k);
      if (rec0 && rec0.masked) return rec0.masked;
      // 尚未分配：占一个序号的"坑"，但把结果缓存在 rec 上，避免重复分配
      const nm = this.build(typeName, original);
      return nm;
    }

    /**
     * 位置级改写时确保映射记录存在，并把「产出文本 → 原文」这对写进去。
     * 记录本体的 masked 就是该值的统一假名（整值路径那条），
     * hitPairs 里额外存"这一处实际产出的文本"，还原时两串都能反查到同一原文。
     */
    _ensureRecForPair(typeName, original, k, pair, hitIdx) {
      let rec = this.records.get(k);
      if (!rec) {
        // 直接构造，避免递归进 hitOverride 分支。
        // 整值假名此刻若还没分配，先留空，等它走到默认路径时由 _touch 补上；
        // 这里不预调 build()，避免白白占掉一个序号。
        rec = {
          original: original,
          type: typeName,
          masked: '',
          rule: this._ruleName ? this._ruleName(typeName) : '一致性假名',
          level: this.LEVEL_OF ? this.LEVEL_OF(typeName) : '中',
          cat: this.CAT_OF ? this.CAT_OF(typeName) : '',
          count: 0,
          hits: [],
          files: [],
          locations: [],
          firstLoc: this.currentLoc || '',
        };
        this.records.set(k, rec);
      }
      if (!rec.hitPairs) rec.hitPairs = [];
      let dup = false;
      for (let i = 0; i < rec.hitPairs.length; i++) if (rec.hitPairs[i].from === pair.from) dup = true;
      if (!dup) rec.hitPairs.push(pair);

      // 把 hits 补齐到 hitIdx 位置，再填这一处，保证序号不推进错位
      const n = Math.max(0, Number(hitIdx) || 0);
      while (rec.hits.length < n) {
        rec.hits.push({ label: '', file: this.currentFile || '', off: false });
      }
      rec.hits[n] = { label: this.currentLoc || '', file: this.currentFile || '', off: false, hitMasked: pair.from };
      rec.count = rec.hits.length;
      if (this.currentLoc && rec.locations) rec.locations.push(this.currentLoc);
      return rec;
    }

    /** 1→A, 2→B … 26→Z, 27→AA */    /** 1→A, 2→B … 26→Z, 27→AA */    /** 1→A, 2→B … 26→Z, 27→AA */
    _letterSeq(n) {
      let s = '';
      while (n > 0) {
        const r = (n - 1) % 26;
        s = String.fromCharCode(65 + r) + s;
        n = Math.floor((n - 1) / 26);
      }
      return s;
    }

    /** 某值是否被用户改写过 */
    hasOverride(typeName, original) {
      return this.overrideValues.has(Mapper.key(typeName, original));
    }

    /**
     * 反向查：这段文本是否被用户指定为"某个识别值的真实脱敏目标"。
     * 返回原始识别值，没有则返回 null。
     */
    overrideSourceOf(typeName, text) {
      return this.overrideTargets.get(Mapper.key(typeName, text)) || null;
    }

    /** 批量：设成"只脱这些值"（其余全部跳过） */
    onlyValues(typeName, originals, allOriginals) {
      const keep = new Set(originals);
      for (const v of allOriginals) {
        if (!keep.has(v)) this.skipValue(typeName, v);
      }
      return this;
    }

    /** 取（或创建）某原文在某类型下的脱敏值 */
    get(typeName, original, opts) {
      // v4.0.x：opts.via 标记识别来源（如 'account' = 对公账户锚点识别）。
      // 类型仍归「银行卡号」、掩码方式相同，但映射表的"脱敏规则"列据此区分来源，
      // 审计时能看出这条是账号而非卡号。
      const via = opts && opts.via ? opts.via : '';
      // v4.0：文本里的这一段如果是用户指定的"真实脱敏目标"，
      // 改用它对应的识别值去查记录，保证假名与整份文件一致、映射表只有一条。
      const srcOf = this.overrideTargets.get(Mapper.key(typeName, original));
      if (srcOf != null) original = srcOf;

      // 用户勾掉了这个具体值 → 原样保留
      if (this.skipValues.has(Mapper.key(typeName, original))) return original;
      const k = Mapper.key(typeName, original);
      const rec = this.records.get(k);

      // v4.0：逐处跳过 / 逐处改写——按「第几次出现」定位。
      // 注意必须用 rec.hits.length 取当前序号，且**无论保留与否都要记一条 hit**，
      // 否则那一处不占号，后续序号会错位（UI 上点第 3 处却脱了第 4 处）。
      //
      // hitSeq 兜底：rec 是「首次命中才创建」的，第一处命中时 rec 不存在，
      // 若此时直接用 0 作为序号，后面每一处创建后也都从 0 开始算——
      // 结果所有位置都落到 0，三处会被改成同一个值。
      const hitIdx = rec ? (rec.hits ? rec.hits.length : 0) : this._pendingHitSeq(typeName, original);
      if (this.skipHits.has(k + '\u0000' + hitIdx)) {
        if (rec) this._hit(rec, this.currentLoc);
        return original;
      }

      // v4.0：这一处被单独改写过 → 只替换用户指定的那一段，用这一处自己的假名。
      // 判断顺序在 skipHit 之后：保留原文的优先级最高。
      const ho = this.hitOverrides.get(k + '\u0000' + hitIdx);
      if (ho) {
        // 计数由 _ensureRecForPair 统一负责（补齐到 hitIdx 并填这一处），
        // 这里不再额外 _hit，否则会多算一次。
        // ho.replacement = 这一处真正要脱敏的那一段；其余部分原样保留。
        // 例：「东溪宏源工程机械有限公司」只填「东溪宏源工程机械」
        //     → 「<假名>有限公司」，而不是把「有限公司」抹掉。
        const at = original.indexOf(ho.replacement);
        // 假名：用户显式指定就用它；否则按**这一处**独立生成。
        // 关键：不能共用 this.build(typeName, ...)，否则这一处的改写值会与
        // 别的位置撞成同一个假名，还原时无法区分。
        let mk = ho.masked;
        if (mk == null || mk === '') mk = this._buildForHit(typeName, ho.replacement, original, hitIdx);
        const produced = at < 0
          ? mk                                             // 锚点不在原文里 → 整段换成假名
          : original.slice(0, at) + mk + original.slice(at + ho.replacement.length);
        // **必须记进映射表**，否则还原时这份改写值反查不到原文，出现"匹配 0%、改过的还原不了"。
        const pair = { from: produced, to: original, type: typeName, orig: original };
        // **必须建 rec**：这条原文可能只在文件里出现这一次，
        // 走了 hitOverride 就不会再走默认分支，rec 永远建不出来
        // → 映射表缺这行 → 还原时反查不到（"匹配 0%"的真因）。
        this._ensureRecForPair(typeName, original, k, pair, hitIdx);
        return produced;
      }

      if (rec) {
        this._hit(rec, this.currentLoc);
        return this._touch(rec);
      }

      const masked = this.build(typeName, original);
      const newRec = {
        type: typeName,
        original: original,
        masked: masked,
        count: 0,                      // 由 _hit/_touch 递增，保证 hits 与 count 同步
        rule: (TYPE_RULE[typeName] || '') + (via === 'account' ? '（账号·锚点识别）' : ''),
        cat: TYPE_CAT[typeName] || 0,
        level: TYPE_LEVEL[typeName] || '',
        files: this.currentFile ? [this.currentFile] : [],
        hits: [],                      // v4.0：每次命中的位置
        // v4.0：用户限定"只脱其中一段"时，**真正被替换的文本**是 overrideValues 里那段，
        // 不是整段识别值。还原功能必须按"真正被替换的"来配对，否则
        // （原值「XX公司」被换成「单位C」，而文件里剩下的「有限公司」还在）
        // 还原时会把整段塞回去，得到「XX公司有限公司」。
        actualOriginal: this.overrideValues.has(k) ? this.overrideValues.get(k) : original,
        // 审计需要知道这行被人工改写/限定过，否则「原始值」列会让用户困惑
        note: this.overrideValues.has(k) ? '仅脱敏其中：' + this.overrideValues.get(k) + '（原识别值：' + original + '）' : '',
      };
      this.records.set(k, newRec);
      // 补上"rec 建立之前已经出现过"的次数，否则序号会从头开始，
      // 导致后面的位置全部错位到第 0 处（三处被改成同一个值）。
      // _pendingSeen 记的是"本处在 rec 建立前已经出现过几次（含本次）"，
      // 所以这里补 pre 条（其中最后一条就是本次），**不要再额外 _hit 一次**。
      // _pendingSeen 记的是"本处在 rec 建立前已经出现过几次（含本次）"，
      // 其中本次由下面的 _hit + _touch 负责，这里只补 pre-1 条历史占位。
      const pre = this._pendingSeen ? (this._pendingSeen.get(k) || 0) : 0;
      const extra = Math.max(pre - 1, 0);
      for (let i = 0; i < extra; i++) {
        newRec.hits.push({ label: '', file: this.currentFile || '', off: false });
      }
      newRec.count += extra;
      // 补上 rec 建立之前暂存的位置级改写对，否则映射表缺这些行、还原找不到
      if (this._pendingHitPairs && this._pendingHitPairs.length) {
        const keep = [];
        const self = this;
        this._pendingHitPairs.forEach(function (it) {
          if (it.key === k) {
            if (!newRec.hitPairs) newRec.hitPairs = [];
            newRec.hitPairs.push(it.pair);
          } else keep.push(it);
        });
        self._pendingHitPairs = keep;
      }
      this._hit(newRec, this.currentLoc);
      return this._touch(newRec);
    }

    /**
     * 记录一条"已用外部方式脱敏"的命中（v3.7：PDF 原位改写）。
     * 与 get() 的区别：掩码值由调用方给定（如 138****5678），不由本模块的假名逻辑生成，
     * 保证映射表 / 审计报告里记录的，跟实际写进文件的内容完全一致。
     * @param {string} typeName
     * @param {string} original
     * @param {string} masked
     * @returns {string} 传入的 masked
     */
    recordMasked(typeName, original, masked, locLabel) {
      const k = Mapper.key(typeName, original);
      const rec = this.records.get(k);
      const mkLoc = () => {
        if (!locLabel) return { label: '', file: this.currentFile || '', off: false };
        return {
          label: locLabel,
          file: this.currentFile || '',
          off: false,
          page: (function () { const m = /第\s*(\d+)\s*页/.exec(locLabel); return m ? Number(m[1]) : undefined; })(),
        };
      };
      if (rec) {
        rec.count += 1;
        this._hit(rec, mkLoc());
        return rec.masked;
      }
      const newRec = {
        type: typeName,
        original: original,
        masked: masked,
        count: 0,
        rule: TYPE_RULE[typeName] || '',
        cat: TYPE_CAT[typeName] || 0,
        level: TYPE_LEVEL[typeName] || '',
        files: this.currentFile ? [this.currentFile] : [],
        hits: [],
      };
      this.records.set(k, newRec);
      this._hit(newRec, mkLoc());
      newRec.count += 1;
      return masked;
    }

    /** 只记录类型与次数、不记录原文的敏感项（密钥/口令、国家秘密标识） */
    record(typeName, displayOriginal) {
      const k = Mapper.key(typeName, '');
      const rec = this.records.get(k);
      if (rec) return this._touch(rec);
      this.records.set(k, {
        type: typeName,
        original: displayOriginal,
        masked: '***',
        count: 1,
        rule: TYPE_RULE[typeName] || '',
        cat: TYPE_CAT[typeName] || 0,
        level: TYPE_LEVEL[typeName] || '',
        files: this.currentFile ? [this.currentFile] : [],
      });
      return '***';
    }

    /**
     * 密钥命中计数。
     * 默认把所有密钥合并成一条「只记类型与次数」的记录；
     * 开启 sealSecret 后改为按原文分组，original 暂存明文，
     * 等前端调 secretbox.sealMapper 就地替换成密文。
     * @param {number} n 命中次数（逐条调用时传 1）
     * @param {string} [value] 命中的原文，仅在 sealSecret 下使用
     */
    bumpSecret(n, value) {
      this.secretHits += n;

      if (this.sealSecret && value) {
        const kv = Mapper.key('密钥/口令', value);
        let recv = this.records.get(kv);
        if (!recv) {
          this.records.set(kv, {
            type: '密钥/口令',
            original: value,
            masked: '***',
            count: 0,
            rule: TYPE_RULE['密钥/口令'] || '',
            cat: TYPE_CAT['密钥/口令'] || 0,
            level: TYPE_LEVEL['密钥/口令'] || '',
            files: [],
            sealed: false,
          });
          recv = this.records.get(kv);
        }
        recv.count += n;
        const ff = this.currentFile;
        if (ff && recv.files.indexOf(ff) < 0) recv.files.push(ff);
        return;
      }

      const k = Mapper.key('密钥/口令', '');
      let rec = this.records.get(k);
      if (!rec) {
        this.records.set(k, {
          type: '密钥/口令',
          original: '***（按策略不记录原文）',
          masked: '***',
          count: 0,
          rule: TYPE_RULE['密钥/口令'] || '',
          cat: TYPE_CAT['密钥/口令'] || 0,
          level: TYPE_LEVEL['密钥/口令'] || '',
          files: [],
        });
        rec = this.records.get(k);
      }
      rec.count = this.secretHits;
      const f = this.currentFile;
      if (f && rec.files.indexOf(f) < 0) rec.files.push(f);
    }

    // ---- 各类型脱敏算法（逐条对齐 desensitize.py） --------------------
    build(typeName, original) {
      switch (typeName) {
        case '身份证号':
          return original.slice(0, 6) + '*'.repeat(Math.max(original.length - 10, 4)) + original.slice(-4);

        case '护照号':
          return original.charAt(0) + '*'.repeat(Math.max(original.length - 3, 1)) + original.slice(-2);

        case '影像/生物识别':
          return '[已移除：生物识别/影像]';

        case '手机号':
          return original.slice(0, 3) + '****' + original.slice(-4);

        case '银行卡号':
          return original.slice(0, 4) + ' **** **** ' + original.slice(-4);

        case '电子邮箱': {
          const at = original.indexOf('@');
          const local = original.slice(0, at);
          const domain = original.slice(at + 1);
          if (local.length <= 1) return '***@' + domain;
          return local.charAt(0) + '***' + local.slice(-1) + '@' + domain;
        }

        case '车牌号':
          return original.slice(0, 2) + '*****';

        case 'IP地址': {
          const parts = original.split('.');
          return parts.slice(0, 2).concat(['*', '*']).join('.');
        }

        case '姓名':
          if (this.nameMode === 'hash') return sha256Hex(this.salt + original).slice(0, 12);
          if (this.nameMode === 'mask') return original.charAt(0) + '*'.repeat(Math.max(original.length - 1, 1));
          return '客户' + this._seq('姓名');

        case '地址':
          return this.maskGeo(Mapper.keepCity(original));

        case '客户名称':
          return '单位' + this._seq('客户名称');

        case '省份':
          if (this.geoMode === 'region') return REGION_OF.get(original) || '其他地区';
          if (this.geoMode === 'mask') return original.charAt(0) + '*'.repeat(Math.max(original.length - 1, 1));
          return '省份' + this._seq('省份');

        case '地市':
          if (this.geoMode === 'mask') return original.charAt(0) + '*'.repeat(Math.max(original.length - 1, 1));
          return '地市' + this._seq('地市');

        case '地名':
          // v4.0.x：乡镇/街道级地名（如「苏稽镇」的「苏稽」），一致性假名
          return '地名' + this._seq('地名');

        default:
          return '***';
      }
    }

    _next(typeName) {
      this.seq[typeName] = (this.seq[typeName] || 0) + 1;
      return this.seq[typeName];
    }

    /** v4.0.x：按 seqMode 生成序号串。'alpha' → A/B/…AA；'num' → 1/2/3 */
    _seq(typeName) {
      const n = this._next(typeName);
      return this.seqMode === 'num' ? String(n) : alphaSeq(n);
    }

    /**
     * 省份 / 地市统一替换入口。
     * 先跑地市：否则"吉林市"会被当成吉林省的简称；先长后短。
     */
    maskGeo(text) {
      const wantCity = this.geoCity && text.indexOf('市') >= 0;
      const wantProv = this.geoProvince && this._mayHaveProvince(text);
      if (!wantCity && !wantProv) return text;

      let out = text;
      if (wantCity) {
        out = out.replace(RE_CITY, (m) => this.get('地市', m));
      }
      if (this.geoProvince && this._mayHaveProvince(out)) {
        out = out.replace(RE_PROV, (m) => this.get('省份', ALIAS2PROV.get(m) || m));
      }
      return out;
    }

    /** 快速预筛：一个字都不以省份简称开头就整段跳过，省掉绝大多数正则开销 */
    _mayHaveProvince(text) {
      return RE_PROV_FIRST.test(text);
    }

    /** 地址截断到市级：省 + 市 保留，其余丢弃，接不上则留前两位 + *** */
    static keepCity(addr) {
      const prov = /^([\u4e00-\u9fa5]{2,10}?(?:省|自治区|特别行政区))/.exec(addr);
      const rest = prov ? addr.slice(prov[0].length) : addr;
      const city = /^([\u4e00-\u9fa5]{2,10}?(?:市|自治州|地区|盟))/.exec(rest);
      if (city) return (prov ? prov[1] : '') + city[1];
      if (prov) return prov[1];
      return addr.slice(0, 2) + '***';
    }

    // ---- 统计 ---------------------------------------------------------
    totalHits() {
      let n = 0;
      this.records.forEach(function (v) { n += v.count; });
      return n;
    }

    statsByType() {
      const out = new Map();
      this.records.forEach(function (v) { out.set(v.type, (out.get(v.type) || 0) + v.count); });
      return out;
    }

    /** 红线编号 -> {count, files:[]} */
    categoryHits() {
      const out = new Map();
      this.records.forEach(function (v) {
        if (!v.cat) return;
        let e = out.get(v.cat);
        if (!e) { e = { count: 0, files: [] }; out.set(v.cat, e); }
        e.count += v.count;
        v.files.forEach(function (f) { if (e.files.indexOf(f) < 0) e.files.push(f); });
      });
      return out;
    }

    /** 12 类逐类汇总（含 0 命中的） */
    auditRows() {
      const hits = this.categoryHits();
      return CATEGORIES.map(function (c) {
        const no = c[0];
        const e = hits.get(no);
        const cnt = e ? e.count : 0;
        return {
          no: no,
          name: c[1],
          count: cnt,
          level: c[2],
          basis: c[3],
          advice: cnt === 0 ? '未命中' : (LEVEL_ADVICE[c[2]] || ''),
          files: e ? e.files : [],
        };
      });
    }

    /** 总体结论：BLOCK > MASKED > SUGGEST > CLEAN */
    verdict() {
      let v = 'CLEAN';
      const hits = this.categoryHits();
      const self = this;
      CATEGORIES.forEach(function (c) {
        const e = hits.get(c[0]);
        if (!e || !e.count) return;
        if (c[2] === '禁止') v = 'BLOCK';
        else if ((c[2] === '极高' || c[2] === '高') && v !== 'BLOCK') v = 'MASKED';
        else if (c[2] === '中' && v === 'CLEAN') v = 'SUGGEST';
      });
      if (self.classifiedHit) v = 'BLOCK';
      return v;
    }

    // ---- 导出 ---------------------------------------------------------
    /** 映射表 CSV 文本（不含 BOM，调用方按需加） */
    toCSV() {
      const rows = [[
        '序号', '红线类别', '信息类型', '风险等级', '原始值',
        '脱敏值', '脱敏规则', '出现次数', '源文件路径', '备注',
      ]];
      let i = 1;
      this.records.forEach(function (v) {
        const cat = v.cat ? (v.cat + '.' + (CATEGORY_MAP.get(v.cat) || ['', ''])[1]) : '';
        const files = v.files.join(FILE_JOIN);
        // 整值那一条：只有分配过假名才有意义
        // （masked 为空 = 该值只在位置级改写里出现过，由下面的 hitPairs 逐行代替）
        if (v.masked) {
          rows.push([
            i++, cat, v.type, v.level,
            // 写**真正被替换的文本**，保证「原始值↔脱敏值」这对能直接用于还原
            (v.actualOriginal == null ? v.original : v.actualOriginal),
            v.masked, v.rule, v.count, files, v.note || '',
          ]);
        }
        // 位置级改写（只脱某一段 / 该处单独换名）：每一处的产出文本单独一行，
        // 否则还原时按假名反查不到——这正是"匹配 0%、改过的还原不了"的根因。
        if (v.hitPairs && v.hitPairs.length) {
          v.hitPairs.forEach(function (p) {
            rows.push([
              i++, cat, p.type || v.type, v.level,
              p.to,          // 原始值 = 这段产出文本真正对应的原文
              p.from,        // 脱敏值 = 文件里实际出现的文本（可含未脱敏后缀）
              (v.rule || '一致性假名') + '（按位置改写）',
              1, files,
              '位置级改写：原文「' + p.orig + '」只替换了指定片段',
            ]);
          });
        }
      });
      // v4.0.x：映射表自带脱敏模式。沿用历史映射时必须校验模式一致（importMappings），
      // 没有这一行就无从校验——同一原文会得到不同假名，还原必错。
      rows.push([]);
      rows.push(['处理参数', '姓名=' + this.nameMode + '；归属地=' + this.geoMode +
        '；序号=' + (this.seqMode === 'num' ? '数字' : '字母'), '', '', '', '', '', '', '']);
      return rows.map(toCSVLine).join('\r\n') + '\r\n';
    }

    /** 审计报告 CSV 文本：12 类逐行 + 表尾结论 */
    toAuditCSV(meta) {
      meta = meta || {};
      const rows = [[
        '红线类别', '类别名称', '命中处数', '风险等级', '依据', '处置建议', '涉及文件',
      ]];
      const self = this;
      this.auditRows().forEach(function (r) {
        rows.push([
          r.no, r.name, r.count, r.level, r.basis, r.advice, r.files.join(FILE_JOIN),
        ]);
      });
      rows.push([]);
      rows.push(['总体结论', verdictLabel(self.verdict()), '', '', '', self.verdict(), '']);
      rows.push(['命中总处数', String(self.totalHits()), '', '', '', '', '']);
      rows.push(['映射条目数', String(self.records.size), '', '', '', '', '']);
      if (meta.encoding || meta.seqMode) {
        rows.push(['处理参数', '编码=' + (meta.encoding || '') +
          '；姓名=' + (meta.nameMode || '') + '；归属地=' + (meta.geoMode || '') +
          '；序号=' + (meta.seqMode === 'num' ? '数字' : '字母'), '', '', '', '', '']);
      }
      if (meta.files != null) rows.push(['处理文件数', String(meta.files), '', '', '', '', '']);
      if (meta.time) rows.push(['生成时间', meta.time, '', '', '', '', '']);
      return rows.map(toCSVLine).join('\r\n') + '\r\n';
    }
  }

  function verdictLabel(v) {
    return {
      BLOCK: '禁止使用AI处理【国家秘密】内容（含最高敏感类别）',
      MASKED: '脱敏后方可上传',
      SUGGEST: '建议脱敏后上传',
      CLEAN: '未发现红线信息，可直接使用',
    }[v] || v;
  }

  function toCSVLine(cells) {
    return cells.map(function (c) {
      const s = String(c == null ? '' : c);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }).join(',');
  }

  return {
    Mapper: Mapper,
    alphaSeq: alphaSeq,
    sha256Hex: sha256Hex,
    toCSVLine: toCSVLine,
    verdictLabel: verdictLabel,
  };
});
