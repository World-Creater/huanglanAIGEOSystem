/* ============================================================
 * GEO 工作台 · AI 智能客服 ai-help-widget.js v1.0
 * 原则：与工作台零逻辑耦合 —— IIFE 隔离 + Shadow DOM 样式隔离，
 *       只读 IndexedDB/localStorage（带结构指纹校验，不符则拒绝出数），
 *       LLM 走本地桥服务 monitor-server.js /llm 代理（key 只存 keys.json）。
 * 注入：geo-dashboard.html 尾部一行 <script src="ai-help-widget.js"></script>
 * ============================================================ */
(function () {
  'use strict';
  if (window.__GEO_HELP_WIDGET__) return;
  window.__GEO_HELP_WIDGET__ = true;

  /* ---------------- 常量 ---------------- */
  var LS = {
    set: 'geo_help_settings', chat: 'geo_help_chat', ovr: 'geo_help_kb_overrides',
    pend: 'geo_help_pending', sess: 'geo_help_session', keys: 'geo_help_keys_cache'
  };
  var DEF_SET = {
    port: 8765, model: 'deepseek-v4.1-flash', temperature: 0.3, maxTokens: 4000,
    sysPrompt: '', snapPeriods: 8, llmOn: true
  };
  var MODEL_PRESETS = [
    'deepseek-v4.1-flash', 'deepseek-v4-pro', 'glm-5.3-flash', 'glm-5.3',
    'kimi-k2.5', 'kimi-k2.6', 'qwen3.8-flash', 'minimax-m3', 'gpt-5.4-mini'
  ];
  var PLATFORM_ORDER = ['DeepSeek', '豆包', '千问', '文心一言', '元宝', 'Kimi', '秘塔', '百度AI搜索', 'Perplexity', 'ChatGPT'];
  var DATA_RE = /(收录|覆盖|广度|深度|趋势|发布|文章|视频|投放|周报|数据|统计|多少|几个|几条|排名|名次|词包|监测|kpi|环比|最新|总结|表现|增长|下降|对比|被引|信源|引用|占比|累计)/i;
  var CHIPS = ['怎么导入 Excel 数据？', '收录广度和深度怎么算？', 'AI 监测采集卡住了怎么办？', 'PPT 月报怎么导出？', '当前各品牌投放了多少文章？', '最新几期的收录趋势怎么样？'];

  /* ---------------- 小工具 ---------------- */
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function uid() { return 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function nowStr() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
  function uuid() { try { return crypto.randomUUID(); } catch (e) { return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12); } }

  /* 轻量 Markdown：**粗体** `代码` - 列表 |表格| 换行 */
  function mdLite(src) {
    var s = esc(src).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
    var lines = s.split(/\n/), out = [], inLi = false, tbl = [];
    var flushTbl = function () {
      if (!tbl.length) return;
      var rows = tbl.filter(function (l) { return !/^\|\s*[-:]+/.test(l) && !/^[-:|\s]+$/.test(l); });
      if (rows.length) {
        var html = '<table>';
        rows.forEach(function (l, ri) {
          var cells = l.replace(/^\||\|$/g, '').split('|');
          html += '<tr>' + cells.map(function (c) { return (ri === 0 ? '<th>' : '<td>') + c.trim() + (ri === 0 ? '</th>' : '</td>'); }).join('') + '</tr>';
        });
        html += '</table>';
        out.push(html);
      }
      tbl = [];
    };
    lines.forEach(function (ln) {
      var t = ln.trim();
      if (/^\|.+\|?$/.test(t)) { if (inLi) { out.push('</ul>'); inLi = false; } tbl.push(t); return; }
      flushTbl();
      if (/^[-•]\s+/.test(t)) { if (!inLi) { out.push('<ul>'); inLi = true; } out.push('<li>' + t.replace(/^[-•]\s+/, '') + '</li>'); }
      else if (/^\d+[.)]\s+/.test(t)) { if (!inLi) { out.push('<ul>'); inLi = true; } out.push('<li>' + t.replace(/^\d+[.)]\s+/, '') + '</li>'); }
      else { if (inLi) { out.push('</ul>'); inLi = false; } if (t) out.push('<div class="mp">' + t + '</div>'); }
    });
    flushTbl();
    if (inLi) out.push('</ul>');
    return out.join('');
  }

  /* ---------------- 设置 ---------------- */
  var set = Object.assign({}, DEF_SET, lsGet(LS.set, {}));
  function saveSet() { lsSet(LS.set, set); }

  /* ---------------- 知识库（基线 + 本地覆盖层） ---------------- */
  var KB_MINI = { version: 'v0-mini', updated: '', entries: [{
    id: 'mini-1', cat: '说明', q: '知识库文件未加载',
    kws: ['知识库', '未加载'], a: '知识库基线文件 kb-help.js 未找到。请确认它和 ai-help-widget.js 在同一目录，且 geo-dashboard.html 是从文件系统直接打开的。', updated: ''
  }] };
  var kbBase = KB_MINI;
  function kbOverrides() { return lsGet(LS.ovr, { add: [], edit: {}, off: [] }); }
  function kbAll() {
    var ov = kbOverrides(), list = [];
    (kbBase.entries || []).forEach(function (e) {
      var ed = ov.edit && ov.edit[e.id];
      if (ed) list.push(Object.assign({}, e, ed, { modified: true }));
      else list.push(Object.assign({}, e));
    });
    (ov.add || []).forEach(function (e) { list.push(Object.assign({ modified: true }, e)); });
    var off = ov.off || [];
    return list.filter(function (e) { return off.indexOf(e.id) < 0; });
  }

  function normQ(s) { return String(s == null ? '' : s).toLowerCase().replace(/[\s，。？！、；：""''「」（）()\[\]\?.,!;:'"…—\-_~·]+/g, ''); }
  function qTokens(s) {
    var t = normQ(s), out = [], i = 0;
    while (i < t.length) {
      if (/[a-z0-9]/.test(t[i])) { var j = i; while (j < t.length && /[a-z0-9]/.test(t[j])) j++; if (j - i >= 2) out.push(t.slice(i, j)); i = j; }
      else { if (i + 1 < t.length) out.push(t.substr(i, 2)); i++; }
    }
    return out.filter(function (x, i2, a2) { return a2.indexOf(x) === i2; });
  }
  function kbSearch(q) {
    var qt = qTokens(q), nq = normQ(q), best = null, scored = [];
    kbAll().forEach(function (e) {
      var kwStr = normQ((e.kws || []).join('') + e.q), qStr = normQ(e.q), aStr = normQ(e.a);
      var sc = 0;
      qt.forEach(function (t) {
        if (normQ(e.kws ? e.kws.join('|') : '').indexOf(t) >= 0) sc += 3;
        else if (qStr.indexOf(t) >= 0) sc += 2;
        else if (aStr.indexOf(t) >= 0) sc += 0.5;
      });
      if (nq.length >= 4 && (qStr.indexOf(nq) >= 0 || nq.indexOf(normQ(e.q).slice(0, nq.length)) >= 0)) sc += 4;
      if (nq.length >= 4 && kwStr.indexOf(nq) >= 0) sc += 2;
      if (sc > 0) scored.push({ e: e, sc: sc });
    });
    scored.sort(function (a, b) { return b.sc - a.sc; });
    if (scored.length) best = scored[0];
    return { best: best, all: scored };
  }

  /* ---------------- 数据适配器（只读 + 指纹） ---------------- */
  function idbReadMain() {
    return new Promise(function (res) {
      var done = false;
      var fin = function (v) { if (!done) { done = true; res(v); } };
      var to = setTimeout(function () { fin(null); }, 4000);
      try {
        var rq = indexedDB.open('geo_main_db', 1);
        rq.onsuccess = function () {
          try {
            var db = rq.result;
            var tx = db.transaction('main', 'readonly').objectStore('main').get('geo_dashboard_data');
            tx.onsuccess = function () { clearTimeout(to); fin(tx.result || null); try { db.close(); } catch (e2) { } };
            tx.onerror = function () { clearTimeout(to); fin(null); };
          } catch (e) { clearTimeout(to); fin(null); }
        };
        rq.onerror = function () { clearTimeout(to); fin(null); };
        rq.onupgradeneeded = function () { /* 只读，不建库 */ };
      } catch (e) { clearTimeout(to); fin(null); }
    });
  }
  function loadMainData() {
    return idbReadMain().then(function (v) {
      if (v) { try { var d = JSON.parse(v); if (d && typeof d === 'object') return d; } catch (e) { } }
      try { var l = localStorage.getItem('geo_dashboard_data'); if (l) { var d2 = JSON.parse(l); if (d2 && typeof d2 === 'object') return d2; } } catch (e2) { }
      return null;
    });
  }
  /* 指纹校验：结构与预期不符 → 拒绝出数（fail-safe） */
  function fpCheck(d) {
    if (!d || typeof d !== 'object') return '数据为空';
    if (!Array.isArray(d.records) || !Array.isArray(d.keywords)) return '缺少 records/keywords 数组';
    for (var i = 0; i < Math.min(d.keywords.length, 3); i++) {
      var k = d.keywords[i];
      if (k && k.periods !== undefined && (typeof k.periods !== 'object' || Array.isArray(k.periods))) return 'keywords.periods 结构不符';
    }
    if (d.brands !== undefined && !Array.isArray(d.brands)) return 'brands 结构不符';
    return null;
  }
  function isIncRecText(t) {
    var s = String(t == null ? '' : t).trim(); if (!s) return false;
    if (s === '正常收录') return true;
    var toks = s.split(/[，,、;；/＋+\s]+/).filter(Boolean);
    return toks.length > 0 && toks.every(function (x) { return /^(?:总|全国|进口|类别)?\d{1,3}$/.test(x); });
  }
  function kwIsInc(k, pk, p) {
    var pv = (k.periods || {})[pk];
    if (pv && pv[p] !== undefined && String(pv[p]).trim() !== '') return true;
    var rv = ((k.recs || {})[pk] || {})[p];
    return rv != null && isIncRecText(rv);
  }
  function buildSnapshot(d, maxPeriods) {
    var fp = fpCheck(d);
    if (fp) return { error: 'SCHEMA_MISMATCH', msg: fp, ts: nowStr() };
    var kws = d.keywords, recs = d.records;
    var platSet = {};
    kws.forEach(function (k) { Object.values(k.periods || {}).forEach(function (pv) { Object.keys(pv || {}).forEach(function (p) { platSet[p] = 1; }); }); });
    kws.forEach(function (k) { Object.values(k.recs || {}).forEach(function (pv) { Object.keys(pv || {}).forEach(function (p) { platSet[p] = 1; }); }); });
    var plats = PLATFORM_ORDER.filter(function (p) { return platSet[p]; }).concat(Object.keys(platSet).filter(function (p) { return PLATFORM_ORDER.indexOf(p) < 0; }));
    var pkSet = {};
    kws.forEach(function (k) { Object.keys(k.periods || {}).forEach(function (pk) { pkSet[pk] = 1; }); });
    kws.forEach(function (k) { Object.keys(k.recs || {}).forEach(function (pk) { pkSet[pk] = 1; }); });
    var pks = Object.keys(pkSet).sort(function (a, b) {
      var pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
      return (pa[0] * 100 + (pa[1] || 0)) - (pb[0] * 100 + (pb[1] || 0));
    });
    var usePks = pks.slice(-Math.max(1, maxPeriods || 8));
    var total = kws.length;
    var periods = usePks.map(function (pk) {
      var perPlat = {}, covered = 0;
      kws.forEach(function (k) { var any = false; plats.forEach(function (p) { if (kwIsInc(k, pk, p)) { perPlat[p] = (perPlat[p] || 0) + 1; any = true; } }); if (any) covered++; });
      var rates = plats.map(function (p) { return total ? (perPlat[p] || 0) / total : 0; });
      var depth = rates.length ? rates.reduce(function (a, b) { return a + b; }, 0) / rates.length : 0;
      return { pk: pk, label: (d.periodLabels || {})[pk] || pk, total: total, covered: covered,
        broadth: total ? +(covered / total * 100).toFixed(1) : 0, depth: +(depth * 100).toFixed(1), perPlat: perPlat };
    });
    var brandMap = {};
    recs.forEach(function (r) {
      if (!r || !r.brand) return;
      if (!brandMap[r.brand]) brandMap[r.brand] = { articles: 0, douyin: 0, recs: 0 };
      brandMap[r.brand].articles += (r.articles || []).length;
      brandMap[r.brand].douyin += (r.douyin || []).length;
      brandMap[r.brand].recs++;
    });
    var brands = {};
    (d.brands || []).forEach(function (b) { var n = typeof b === 'string' ? b : (b && b.name); if (n) brands[n] = brands[n] || { articles: 0, douyin: 0, recs: 0 }; });
    Object.keys(brandMap).forEach(function (n) { brands[n] = brandMap[n]; });
    var dates = recs.map(function (r) { return r.date; }).filter(Boolean).sort();
    var mon = (d.monitor && d.monitor.items) || [];
    var snap = {
      ts: nowStr(), fp: 'ok', kwTotal: total,
      brands: Object.keys(brands).map(function (n) { return { name: n, articles: brands[n].articles || 0, douyin: brands[n].douyin || 0, records: brands[n].recs || 0 }; }),
      platforms: plats, periodCount: pks.length,
      periods: periods,
      recordsTotal: recs.length, recordsDateRange: dates.length ? [dates[0], dates[dates.length - 1]] : [],
      monitorItems: mon.length,
      monitorLast: mon.slice(-3).map(function (m) { return { platform: m.platform, keyword: m.keyword, mentioned: m.mentioned, rank: m.rank, at: m.at }; })
    };
    /* 体积保险：超过 9000 字符就砍 periods 明细 */
    while (JSON.stringify(snap).length > 9000 && snap.periods.length > 2) snap.periods.shift();
    return snap;
  }

  /* ---------------- 桥服务（keys.json 唯一 Key 库 + /llm 代理复用） ---------------- */
  var bridge = { on: false, keys: null, lastTry: 0 };
  function bridgePort() { return set.port || 8765; }
  function fetchKeysJsonp(cb) {
    var old = window.__GEO_KEYS__;   /* 桥服务 /keys.js 下发的就是 __GEO_KEYS__（与工作台同一临时变量，读完还原） */
    var s = document.createElement('script');
    var done = false;
    var fin = function (ok) { if (!done) { done = true; try { s.remove(); } catch (e) { } window.__GEO_KEYS__ = old; cb(ok); } };
    var to = setTimeout(function () { fin(false); }, 2500);
    s.src = 'http://127.0.0.1:' + bridgePort() + '/keys.js?t=' + Date.now();
    s.onload = function () {
      clearTimeout(to);
      var k = window.__GEO_KEYS__;
      window.__GEO_KEYS__ = old; try { s.remove(); } catch (e) { }
      if (k && typeof k === 'object' && ((k.kbLLM && k.kbLLM.apiKey) || k.deepseek)) {
        lsSet(LS.keys, k); bridge.keys = k; fin(true);
      } else fin(false);
    };
    s.onerror = function () { clearTimeout(to); fin(false); };
    document.head.appendChild(s);
  }
  function bridgePing(cb) {
    bridge.lastTry = Date.now();
    fetchKeysJsonp(function (ok) { bridge.on = ok; renderStatus(); if (cb) cb(ok); });
  }
  function llmReady() {
    if (!set.llmOn) return { ok: false, why: 'AI 模式已在设置里关闭' };
    if (!bridge.on) return { ok: false, why: '桥服务离线（双击 启动监测.bat 启动）' };
    var k = bridge.keys || lsGet(LS.keys, null) || {};
    var kbLLM = (k.kbLLM && typeof k.kbLLM === 'object') ? k.kbLLM : {};
    var apiKey = (kbLLM.apiKey || k.deepseek || '').trim();
    if (!apiKey) return { ok: false, why: '未配置 API Key（编辑 工作台/keys.json 的 kbLLM 段）' };
    return { ok: true, baseURL: (kbLLM.baseURL || '').trim(), apiKey: apiKey };
  }
  function llmCall(messages, opt) {
    var o = opt || {}, r = llmReady();
    if (!r.ok) return Promise.reject(new Error(r.why));
    var body = {
      baseURL: r.baseURL, apiKey: r.apiKey, model: o.model || set.model,
      messages: messages, temperature: o.temperature != null ? +o.temperature : +set.temperature,
      maxTokens: +set.maxTokens || 4000, session: getSession()
    };
    return fetch('http://127.0.0.1:' + bridgePort() + '/llm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (resp) { return resp.json(); }).then(function (j) {
      if (!j || !j.ok) throw new Error(j && j.error ? j.error : '桥服务返回异常');
      if (j.status !== 200 && j.data && j.data.error && j.data.error.message) throw new Error(String(j.data.error.message).slice(0, 140));
      var m0 = (j.data && j.data.choices && j.data.choices[0] && j.data.choices[0].message) || {};
      var fr = (j.data && j.data.choices && j.data.choices[0] && j.data.choices[0].finish_reason) || '';
      var txt = String(m0.content || '').trim();
      if (!txt && m0.reasoning_content) txt = String(m0.reasoning_content).trim();
      txt = txt.replace(/^<think>[\s\S]*?<\/think>\s*/i, '').trim();
      if (!txt) throw new Error('AI 返回为空' + (fr === 'length' ? '（输出额度被思考耗尽，可调大 max tokens 或重试）' : ''));
      return txt;
    }).catch(function (e) {
      if (String(e.message).indexOf('Failed to fetch') >= 0) { bridge.on = false; renderStatus(); throw new Error('桥服务离线（双击 启动监测.bat 启动）'); }
      throw e;
    });
  }
  function fetchModelList(cb) {
    var r = llmReady(); if (!r.ok) return cb(null, r.why);
    fetch('http://127.0.0.1:' + bridgePort() + '/models', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseURL: r.baseURL, apiKey: r.apiKey, session: getSession() })
    }).then(function (x) { return x.json(); }).then(function (j) {
      var ids = [];
      try { ids = (j.data && j.data.data || []).map(function (m) { return m.id; }).filter(Boolean); } catch (e) { }
      cb(ids, null);
    }).catch(function (e) { cb(null, e.message); });
  }
  function getSession() {
    var s = null;
    try { s = sessionStorage.getItem(LS.sess); } catch (e) { }
    if (!s) { s = uuid(); try { sessionStorage.setItem(LS.sess, s); } catch (e2) { } }
    return s;
  }

  /* ---------------- 待补问题池 ---------------- */
  function pendingList() { return lsGet(LS.pend, []); }
  function addPending(q) {
    var nq = normQ(q); if (!nq) return;
    var list = pendingList();
    if (list.some(function (x) { return normQ(x.q) === nq; })) return;
    list.push({ q: q, ts: nowStr() });
    if (list.length > 200) list = list.slice(-200);
    lsSet(LS.pend, list);
  }
  function delPending(q) { lsSet(LS.pend, pendingList().filter(function (x) { return x.q !== q; })); }

  /* ---------------- 聊天记录 ---------------- */
  function chatList() { return lsGet(LS.chat, []); }
  function chatPush(role, text, meta) { var l = chatList(); l.push({ role: role, text: text, meta: meta || null, ts: nowStr() }); if (l.length > 120) l = l.slice(-120); lsSet(LS.chat, l); }
  function chatClear() { lsSet(LS.chat, []); try { sessionStorage.removeItem(LS.sess); } catch (e) { } }

  /* ---------------- UI ---------------- */
  var host = document.createElement('div');
  host.id = 'geo-help-host';
  host.style.cssText = 'position:fixed;right:22px;bottom:22px;z-index:2147483000;width:0;height:0;';
  document.body.appendChild(host);
  var root = host.attachShadow({ mode: 'open' });

  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}',
    '.ball{position:fixed;right:22px;bottom:22px;width:54px;height:54px;border-radius:50%;background:#2E75B6;color:#fff;font-size:26px;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 4px 14px rgba(31,78,121,.35);transition:transform .15s;user-select:none}',
    '.ball:hover{transform:scale(1.08)}',
    '.win{position:fixed;right:22px;bottom:86px;width:400px;height:600px;background:#fff;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.22);display:none;flex-direction:column;overflow:hidden;border:1px solid #d8dee6}',
    '.win.open{display:flex}',
    '.hd{background:#1F4E79;color:#fff;padding:0 12px;height:46px;display:flex;align-items:center;gap:8px;flex-shrink:0}',
    '.hd .ttl{font-size:14px;font-weight:500;flex:1}',
    '.hd .sub{font-size:11px;opacity:.85;display:flex;align-items:center;gap:4px}',
    '.dot{width:8px;height:8px;border-radius:50%;background:#9fb6c9;display:inline-block}',
    '.dot.on{background:#4cd964}.dot.off{background:#e24b4a}',
    '.hbtn{background:rgba(255,255,255,.14);border:none;color:#fff;font-size:12px;padding:5px 9px;border-radius:7px;cursor:pointer}',
    '.hbtn:hover{background:rgba(255,255,255,.26)}',
    '.body{flex:1;overflow-y:auto;background:#f5f6f8;padding:12px;display:none}',
    '.body.cur{display:block}',
    '.msg{max-width:86%;margin:6px 0;padding:9px 12px;border-radius:12px;font-size:13px;line-height:1.65;word-break:break-word;white-space:pre-wrap}',
    '.msg.user{background:#2E75B6;color:#fff;margin-left:auto;border-bottom-right-radius:4px}',
    '.msg.bot{background:#fff;border:1px solid #e2e6ec;color:#1c1c1c;border-bottom-left-radius:4px}',
    '.msg.bot .mp{margin:2px 0}.msg.bot ul{margin:4px 0;padding-left:18px}',
    '.msg.bot code{background:#eef1f5;padding:1px 5px;border-radius:4px;font-size:12px}',
    '.msg.bot table{border-collapse:collapse;margin:6px 0;font-size:12px;width:100%}',
    '.msg.bot th,.msg.bot td{border:1px solid #d8dee6;padding:4px 8px;text-align:left}',
    '.msg.bot th{background:#eef3f9;font-weight:500}',
    '.msg .tag{display:inline-block;font-size:10px;color:#8a94a3;margin-top:6px}',
    '.msg.typing{color:#8a94a3}',
    '.rel{font-size:11px;color:#2E75B6;cursor:pointer;margin:2px 10px;display:block}',
    '.rel:hover{text-decoration:underline}',
    '.chips{padding:6px 12px;display:flex;flex-wrap:wrap;gap:6px;background:#f5f6f8;border-top:1px solid #e8ebef;flex-shrink:0;max-height:96px;overflow-y:auto}',
    '.chip{font-size:11px;padding:4px 10px;border-radius:20px;background:#fff;border:1px solid #c9d4e2;color:#2E75B6;cursor:pointer;white-space:nowrap}',
    '.chip:hover{background:#e6f1fb}',
    '.ft{display:flex;padding:10px 12px;gap:8px;background:#fff;border-top:1px solid #e8ebef;flex-shrink:0}',
    '.ft input{flex:1;border:1px solid #c9d4e2;border-radius:9px;padding:8px 10px;font-size:13px;outline:none}',
    '.ft input:focus{border-color:#2E75B6}',
    '.ft button{background:#2E75B6;border:none;color:#fff;border-radius:9px;padding:0 16px;font-size:13px;cursor:pointer}',
    '.ft button:disabled{background:#a9bcd0;cursor:not-allowed}',
    '.panel{padding:14px;overflow-y:auto}',
    '.panel h3{font-size:13px;margin:14px 0 8px;color:#1F4E79;font-weight:500}',
    '.panel h3:first-child{margin-top:0}',
    '.panel label{display:block;font-size:12px;color:#5f6b7a;margin:8px 0 3px}',
    '.panel input[type=text],.panel input[type=number],.panel textarea,.panel select{width:100%;border:1px solid #c9d4e2;border-radius:7px;padding:7px 9px;font-size:12px;outline:none;font-family:inherit}',
    '.panel textarea{min-height:70px;resize:vertical;line-height:1.5}',
    '.btnrow{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}',
    '.btn{border:1px solid #c9d4e2;background:#fff;color:#2E75B6;border-radius:8px;padding:7px 13px;font-size:12px;cursor:pointer}',
    '.btn.primary{background:#2E75B6;color:#fff;border-color:#2E75B6}',
    '.btn.danger{color:#e24b4a;border-color:#e24b4a}',
    '.btn:hover{opacity:.9}',
    '.hint{font-size:11px;color:#8a94a3;line-height:1.6;margin-top:6px}',
    '.kitem{border:1px solid #e2e6ec;border-radius:8px;padding:8px 10px;margin:6px 0;font-size:12px;cursor:pointer;background:#fff}',
    '.kitem:hover{border-color:#2E75B6}',
    '.kitem .kq{font-weight:500;color:#1c1c1c}',
    '.kitem .kcat{font-size:10px;color:#fff;background:#2E75B6;border-radius:4px;padding:1px 6px;margin-right:6px}',
    '.kitem .koff{background:#9aa5b1}',
    '.back{font-size:12px;color:#2E75B6;cursor:pointer;margin-bottom:10px;display:inline-block}'
  ].join('');

  root.innerHTML = '<style>' + CSS + '</style>' +
    '<div class="ball" id="ghBall">🤖</div>' +
    '<div class="win" id="ghWin">' +
      '<div class="hd">' +
        '<span class="ttl">工作台助手</span>' +
        '<span class="sub" id="ghStat"><span class="dot" id="ghDot"></span><span id="ghStatTxt">检测中</span></span>' +
        '<button class="hbtn" id="ghBtnKb">知识库</button>' +
        '<button class="hbtn" id="ghBtnPend">待补</button>' +
        '<button class="hbtn" id="ghBtnSet">⚙</button>' +
        '<button class="hbtn" id="ghBtnClear">🗑</button>' +
        '<button class="hbtn" id="ghBtnClose">—</button>' +
      '</div>' +
      '<div class="body cur" id="ghChat"></div>' +
      '<div class="body" id="ghSet"></div>' +
      '<div class="body" id="ghKb"></div>' +
      '<div class="body" id="ghPend"></div>' +
      '<div class="chips" id="ghChips"></div>' +
      '<div class="ft"><input id="ghInput" placeholder="输入问题，回车发送…"><button id="ghSend">发送</button></div>' +
    '</div>';

  var $ = function (id) { return root.getElementById(id); };
  var win = $('ghWin'), chatEl = $('ghChat'), input = $('ghInput'), sendBtn = $('ghSend'), chipsEl = $('ghChips');
  var open = false, busy = false;

  function switchBody(id) {
    ['ghChat', 'ghSet', 'ghKb', 'ghPend'].forEach(function (b) { $(b).classList.toggle('cur', b === id); });
    chipsEl.style.display = (id === 'ghChat') ? 'flex' : 'none';
    if (id === 'ghSet') renderSettings();
    if (id === 'ghKb') renderKb('');
    if (id === 'ghPend') renderPend();
  }
  function renderStatus() {
    var dot = $('ghDot'), txt = $('ghStatTxt');
    dot.className = 'dot' + (bridge.on ? ' on' : ' off');
    txt.textContent = bridge.on ? 'AI 就绪' : '桥离线·仅知识库';
  }

  function addMsg(role, html, tag) {
    var d = document.createElement('div');
    d.className = 'msg ' + role;
    if (role === 'bot') d.innerHTML = html + (tag ? '<span class="tag">' + esc(tag) + '</span>' : '');
    else d.textContent = html;
    chatEl.appendChild(d);
    chatEl.scrollTop = chatEl.scrollHeight;
    return d;
  }
  function addRelated(entries) {
    entries.forEach(function (e) {
      var a = document.createElement('span');
      a.className = 'rel'; a.textContent = '相关：' + e.q;
      a.onclick = function () { ask(e.q); };
      chatEl.appendChild(a);
    });
    chatEl.scrollTop = chatEl.scrollHeight;
  }
  function renderChips() {
    chipsEl.innerHTML = '';
    CHIPS.forEach(function (c) {
      var b = document.createElement('span');
      b.className = 'chip'; b.textContent = c;
      b.onclick = function () { ask(c); };
      chipsEl.appendChild(b);
    });
  }
  function restoreChat() {
    chatEl.innerHTML = '';
    var l = chatList();
    if (!l.length) {
      addMsg('bot', mdLite('你好岚哥，我是工作台助手 🤖\n说明书类问题我会直接查知识库回答；涉及**数据**的问题（收录/趋势/投放）我会结合工作台里的真实数据分析。\n点下方快捷问题开始，或直接输入。'));
      return;
    }
    l.forEach(function (m) { addMsg(m.role, m.role === 'bot' ? mdLite(m.text) : m.text, m.meta && m.meta.src); });
  }

  /* ---------------- 问答主流程 ---------------- */
  function ask(q) {
    q = String(q || '').trim();
    if (!q || busy) return;
    addMsg('user', q);
    chatPush('user', q);
    input.value = '';
    busy = true; sendBtn.disabled = true;

    var hit = kbSearch(q);
    var wantData = DATA_RE.test(q);

    /* ① 知识库命中且非强数据意图 → 直接答 */
    if (hit.best && hit.best.sc >= 6 && !(wantData && hit.best.sc < 10)) {
      var e = hit.best.e;
      var html = mdLite(e.a);
      var d = addMsg('bot', html, '知识库 · ' + (e.cat || '') + (e.modified ? '（已本地修改）' : ''));
      chatPush('bot', e.a, { src: 'kb' });
      var rel = hit.all.slice(1, 3).filter(function (x) { return x.sc >= 4; }).map(function (x) { return x.e; });
      addRelated(rel);
      /* 记录命中（喂给管理面板排序用） */
      var hits = lsGet('geo_help_kb_hits', {}); hits[e.id] = (hits[e.id] || 0) + 1; lsSet('geo_help_kb_hits', hits);
      busy = false; sendBtn.disabled = false;
      return;
    }

    /* ② AI 路 */
    var r = llmReady();
    if (!r.ok) {
      addMsg('bot', mdLite('这个问题我先记到**待补问题池**了。\n\n当前 AI 模式不可用：' + r.why + '\n\n可以先试试知识库里已有的内容，或者打开桥服务后再问我一次。'), '知识库未命中');
      chatPush('bot', '（知识库未命中，AI 不可用：' + r.why + '）', { src: 'miss' });
      addPending(q);
      busy = false; sendBtn.disabled = false;
      return;
    }
    var typ = addMsg('bot', '思考中…', null); typ.classList.add('typing');
    loadMainData().then(function (data) {
      var snap = data ? buildSnapshot(data, set.snapPeriods) : { error: 'NO_DATA', ts: nowStr() };
      var ctx = '';
      if (wantData || (snap && !snap.error)) {
        ctx += '【当前工作台数据快照（只读，截至 ' + snap.ts + '）】\n';
        ctx += snap.error === 'SCHEMA_MISMATCH'
          ? '数据结构指纹校验未通过（' + snap.msg + '），请勿编造数据，直接说明数据适配器需要更新。'
          : (snap.error === 'NO_DATA' ? '工作台暂无数据。' : JSON.stringify(snap));
        ctx += '\n\n';
      }
      var refs = hit.all.slice(0, 3);
      if (refs.length) {
        ctx += '【知识库相关条目（可参考，未命中所以仅供参考）】\n' +
          refs.map(function (x) { return 'Q:' + x.e.q + '\nA:' + String(x.e.a).slice(0, 300); }).join('\n---\n') + '\n\n';
      }
      ctx += '【用户问题】' + q;
      var sys = (set.sysPrompt || '').trim() ||
        '你是 GEO 运营工作台（geo-dashboard，家居建材行业多品牌 GEO 优化工具）的内置助手「阿沃」。用简体中文回答，务实、简洁、分点，不夸大。涉及数据时必须引用快照里的真实数字，并注明"数据截至 xx"。知识库没有、快照也没有的信息不要编造。回答使用轻量 Markdown（**加粗**、- 列表）。工作台数据是只读的。';
      var hist = chatList().slice(-7, -1).map(function (m) { return { role: m.role === 'user' ? 'user' : 'assistant', content: m.text }; });
      var messages = [{ role: 'system', content: sys }].concat(hist).concat([{ role: 'user', content: ctx }]);
      return llmCall(messages);
    }).then(function (txt) {
      typ.remove();
      addMsg('bot', mdLite(txt), 'AI · ' + set.model);
      chatPush('bot', txt, { src: 'ai' });
      if (!hit.best || hit.best.sc < 6) addPending(q);
      busy = false; sendBtn.disabled = false;
    }).catch(function (e) {
      typ.remove();
      addMsg('bot', mdLite('AI 回答失败：' + e.message + '\n\n这个问题已记入待补问题池。知识库问答不受影响，可以先问说明书类问题。'), '失败');
      chatPush('bot', '（AI 失败：' + e.message + '）', { src: 'miss' });
      addPending(q);
      busy = false; sendBtn.disabled = false;
    });
  }

  /* ---------------- 设置面板 ---------------- */
  function renderSettings() {
    var el = $('ghSet');
    var k = bridge.keys || lsGet(LS.keys, null) || {};
    var kbLLM = (k.kbLLM && typeof k.kbLLM === 'object') ? k.kbLLM : {};
    var keySrc = (kbLLM.apiKey || k.deepseek) ? ('key 来源：工作台/keys.json（kbLLM 段）· 尾号 ' + String(kbLLM.apiKey || k.deepseek).slice(-4))
      : '未拿到 key（桥服务开启动后自动同步 keys.json）';
    el.innerHTML = '<span class="back" id="ghBack1">‹ 返回对话</span>' +
      '<h3>AI 模型（OpenCode Go · keys.json 统一供 key）</h3>' +
      '<label>模型 ID</label><input type="text" id="ghMdl" value="' + esc(set.model) + '" list="ghMdlList">' +
      '<datalist id="ghMdlList">' + MODEL_PRESETS.map(function (m) { return '<option value="' + m + '">'; }).join('') + '</datalist>' +
      '<div class="btnrow"><button class="btn" id="ghPullModels">🔄 拉取可用模型</button><span class="hint" id="ghMdlHint">' + esc(keySrc) + '</span></div>' +
      '<h3>生成参数</h3>' +
      '<label>temperature（0~2，越低越严谨）</label><input type="number" id="ghTemp" step="0.1" min="0" max="2" value="' + esc(set.temperature) + '">' +
      '<label>max tokens（思考型模型建议 ≥3000）</label><input type="number" id="ghMax" step="100" min="200" value="' + esc(set.maxTokens) + '">' +
      '<h3>数据快照</h3>' +
      '<label>随问题附带的最近周期数</label><input type="number" id="ghSnap" min="1" max="26" value="' + esc(set.snapPeriods) + '">' +
      '<h3>桥服务</h3>' +
      '<label>端口（与 启动监测.bat 一致）</label><input type="number" id="ghPort" min="1" max="65535" value="' + esc(set.port) + '">' +
      '<h3>系统提示词（留空用默认）</h3>' +
      '<textarea id="ghSys">' + esc(set.sysPrompt) + '</textarea>' +
      '<label style="display:flex;align-items:center;gap:6px;margin-top:10px"><input type="checkbox" id="ghLlmOn" ' + (set.llmOn ? 'checked' : '') + '> 启用 AI 模式（关闭则只用知识库）</label>' +
      '<div class="btnrow"><button class="btn primary" id="ghSaveSet">💾 保存设置</button><button class="btn" id="ghPing">重新检测桥服务</button></div>' +
      '<div class="hint">AI Key 不在网页上填——统一由本地 keys.json 管理（kbLLM 段），桥服务开着即自动同步，改 key 用记事本编辑该文件。</div>';
    $('ghBack1').onclick = function () { switchBody('ghChat'); };
    $('ghSaveSet').onclick = function () {
      set.model = $('ghMdl').value.trim() || DEF_SET.model;
      set.temperature = Math.max(0, Math.min(2, +$('ghTemp').value || 0.3));
      set.maxTokens = Math.max(200, +$('ghMax').value || 4000);
      set.snapPeriods = Math.max(1, Math.min(26, +$('ghSnap').value || 8));
      set.port = Math.max(1, Math.min(65535, +$('ghPort').value || 8765));
      set.sysPrompt = $('ghSys').value;
      set.llmOn = $('ghLlmOn').checked;
      saveSet(); bridgePing();
      alert('设置已保存');
    };
    $('ghPing').onclick = function () { bridgePing(function (ok) { alert(ok ? '桥服务在线' : '桥服务离线：双击 启动监测.bat'); }); };
    $('ghPullModels').onclick = function () {
      var h = $('ghMdlHint'); h.textContent = '拉取中…';
      fetchModelList(function (ids, err) {
        if (err) { h.textContent = '拉取失败：' + err; return; }
        if (!ids.length) { h.textContent = '端点未返回模型列表'; return; }
        var dl = $('ghMdlList'); dl.innerHTML = ids.map(function (m) { return '<option value="' + esc(m) + '">'; }).join('');
        h.textContent = '已拉取 ' + ids.length + ' 个模型，输入框可下拉选择';
      });
    };
  }

  /* ---------------- 知识库管理面板 ---------------- */
  function renderKb(filter) {
    var el = $('ghKb');
    var all = kbAll();
    var f = normQ(filter || '');
    var list = f ? all.filter(function (e) { return normQ(e.q + (e.kws || []).join('') + e.cat).indexOf(f) >= 0; }) : all;
    var hits = lsGet('geo_help_kb_hits', {});
    el.innerHTML = '<span class="back" id="ghBack2">‹ 返回对话</span>' +
      '<h3>知识库（基线 ' + esc(kbBase.version || '?') + ' · ' + all.length + ' 条）</h3>' +
      '<input type="text" id="ghKbSearch" placeholder="搜索条目…" value="' + esc(filter || '') + '">' +
      '<div class="btnrow"><button class="btn primary" id="ghKbAdd">＋ 新增条目</button>' +
      '<button class="btn" id="ghKbExport">导出合并 JSON</button>' +
      '<button class="btn" id="ghKbImport">导入覆盖层</button>' +
      '<button class="btn danger" id="ghKbReset">清空本地修改</button></div>' +
      '<div class="hint">点条目可编辑（改动存本地覆盖层，不动基线文件）；需固化新基线时导出 JSON 交开发者回写 kb-help.js。</div>' +
      '<div id="ghKbList">' + list.map(function (e) {
        return '<div class="kitem" data-id="' + esc(e.id) + '"><span class="kcat">' + esc(e.cat || '未分类') + '</span>' +
          (kbOverrides().off.indexOf(e.id) >= 0 ? '' : '') +
          '<span class="kq">' + esc(e.q) + '</span>' +
          '<span class="hint">命中 ' + (hits[e.id] || 0) + ' 次' + (e.modified ? ' · 已本地修改' : '') + '</span></div>';
      }).join('') + (list.length ? '' : '<div class="hint">无匹配条目</div>') + '</div>';
    $('ghBack2').onclick = function () { switchBody('ghChat'); };
    $('ghKbSearch').oninput = function () { renderKb(this.value); };
    $('ghKbAdd').onclick = function () { renderKbEditor(null); };
    $('ghKbExport').onclick = function () {
      var merged = { version: (kbBase.version || 'v0') + '-merged-' + nowStr().replace(/[\s:]/g, ''), updated: nowStr(), entries: kbAll().map(function (e) { var c = Object.assign({}, e); delete c.modified; return c; }) };
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(merged, null, 2)], { type: 'application/json' }));
      a.download = 'kb-help-export.json'; a.click();
    };
    $('ghKbImport').onclick = function () {
      var inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json';
      inp.onchange = function () {
        var fr = new FileReader();
        fr.onload = function () {
          try {
            var j = JSON.parse(fr.result);
            var ov = kbOverrides();
            var baseIds = {}; (kbBase.entries || []).forEach(function (e) { baseIds[e.id] = 1; });
            (j.entries || []).forEach(function (e) {
              if (!e || !e.id || !e.q || !e.a) return;
              if (baseIds[e.id]) ov.edit[e.id] = { q: e.q, a: e.a, kws: e.kws || [], cat: e.cat || '' };
              else { ov.add = ov.add.filter(function (x) { return x.id !== e.id; }); ov.add.push(e); }
            });
            lsSet(LS.ovr, ov); alert('导入完成'); renderKb('');
          } catch (e2) { alert('JSON 解析失败：' + e2.message); }
        };
        fr.readAsText(inp.files[0]);
      };
      inp.click();
    };
    $('ghKbReset').onclick = function () {
      if (!confirm('清空全部本地修改（新增/编辑/停用），恢复基线？')) return;
      lsSet(LS.ovr, { add: [], edit: {}, off: [] }); renderKb('');
    };
    Array.prototype.forEach.call(el.querySelectorAll('.kitem'), function (it) {
      it.onclick = function () {
        var e = kbAll().filter(function (x) { return x.id === it.getAttribute('data-id'); })[0];
        if (e) renderKbEditor(e);
      };
    });
  }
  function renderKbEditor(e) {
    var el = $('ghKb');
    var isNew = !e;
    e = e || { id: uid(), cat: 'AI 客服', q: '', kws: [], a: '', updated: nowStr() };
    el.innerHTML = '<span class="back" id="ghBack3">‹ 返回列表</span>' +
      '<h3>' + (isNew ? '新增条目' : '编辑条目 · ' + esc(e.id)) + '</h3>' +
      '<label>问题（标题）</label><input type="text" id="ghEq" value="' + esc(e.q) + '">' +
      '<label>分类</label><input type="text" id="ghEcat" value="' + esc(e.cat || '') + '">' +
      '<label>匹配关键词（逗号分隔，命中权重最高）</label><input type="text" id="ghEkws" value="' + esc((e.kws || []).join(',')) + '">' +
      '<label>答案（支持 **粗体** `代码` - 列表）</label><textarea id="ghEa" style="min-height:180px">' + esc(e.a) + '</textarea>' +
      '<div class="btnrow"><button class="btn primary" id="ghESave">💾 保存</button>' +
      (isNew ? '' : '<button class="btn danger" id="ghEDel">删除条目</button>') + '</div>';
    $('ghBack3').onclick = function () { renderKb(''); };
    $('ghESave').onclick = function () {
      var q = $('ghEq').value.trim(), a2 = $('ghEa').value.trim();
      if (!q || !a2) { alert('问题和答案不能为空'); return; }
      var item = { id: e.id, q: q, a: a2, cat: $('ghEcat').value.trim() || '未分类', kws: $('ghEkws').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean), updated: nowStr() };
      var ov = kbOverrides();
      var baseIds = {}; (kbBase.entries || []).forEach(function (x) { baseIds[x.id] = 1; });
      if (baseIds[e.id]) ov.edit[e.id] = item;
      else { ov.add = ov.add.filter(function (x) { return x.id !== e.id; }); ov.add.push(item); }
      lsSet(LS.ovr, ov); alert('已保存（本地覆盖层）'); renderKb('');
    };
    if (!isNew) $('ghEDel').onclick = function () {
      if (!confirm('删除该条目？')) return;
      var ov = kbOverrides();
      ov.add = (ov.add || []).filter(function (x) { return x.id !== e.id; });
      if (ov.edit && ov.edit[e.id]) delete ov.edit[e.id];
      ov.off = (ov.off || []); if (ov.off.indexOf(e.id) < 0) ov.off.push(e.id);
      lsSet(LS.ovr, ov); renderKb('');
    };
  }

  /* ---------------- 待补问题池面板 ---------------- */
  function renderPend() {
    var el = $('ghPend');
    var list = pendingList();
    el.innerHTML = '<span class="back" id="ghBack4">‹ 返回对话</span>' +
      '<h3>待补问题池（' + list.length + '）</h3>' +
      '<div class="hint">答不上来的问题自动进池。点「转条目」补一条知识库答案；「AI 起草」让 AI 参考现有知识库先写草稿，你校对后保存。</div>' +
      '<div class="btnrow"><button class="btn danger" id="ghPendClear">清空池子</button></div>' +
      (list.length ? list.slice().reverse().map(function (p) {
        return '<div class="kitem"><span class="kq">' + esc(p.q) + '</span><div class="hint">' + esc(p.ts) + '</div>' +
          '<div class="btnrow"><button class="btn primary" data-q="' + esc(p.q) + '" data-act="draft">✍ AI 起草</button>' +
          '<button class="btn" data-q="' + esc(p.q) + '" data-act="conv">转条目</button>' +
          '<button class="btn danger" data-q="' + esc(p.q) + '" data-act="del">忽略</button></div></div>';
      }).join('') : '<div class="hint">池子是空的，很干净 👍</div>');
    $('ghBack4').onclick = function () { switchBody('ghChat'); };
    $('ghPendClear').onclick = function () { if (confirm('清空待补问题池？')) { lsSet(LS.pend, []); renderPend(); } };
    Array.prototype.forEach.call(el.querySelectorAll('button[data-act]'), function (b) {
      b.onclick = function () {
        var q = b.getAttribute('data-q'), act = b.getAttribute('data-act');
        if (act === 'del') { delPending(q); renderPend(); return; }
        if (act === 'conv') { switchBody('ghKb'); renderKbEditor({ id: uid(), q: q, kws: qTokens(q), a: '', cat: 'AI 客服' }); return; }
        if (act === 'draft') {
          b.textContent = '起草中…'; b.disabled = true;
          var hit = kbSearch(q);
          var ctx = '请为 GEO 运营工作台的客服知识库撰写一条新条目的答案。\n【问题】' + q + '\n【现有知识库参考】\n' +
            (hit.all.slice(0, 3).map(function (x) { return 'Q:' + x.e.q + ' A:' + String(x.e.a).slice(0, 200); }).join('\n') || '（无）') +
            '\n要求：简体中文、务实简洁、分点、只写答案本身（不超过 200 字），风格与现有条目一致。';
          llmCall([{ role: 'user', content: ctx }], { temperature: 0.2 }).then(function (txt) {
            switchBody('ghKb');
            renderKbEditor({ id: uid(), q: q, kws: qTokens(q), a: txt, cat: 'AI 客服' });
          }).catch(function (e2) { alert('AI 起草失败：' + e2.message); b.disabled = false; b.textContent = '✍ AI 起草'; });
        }
      };
    });
  }

  /* ---------------- 事件 ---------------- */
  $('ghBall').onclick = function () {
    open = !open;
    win.classList.toggle('open', open);
    if (open) { restoreChat(); bridgePing(); }
  };
  $('ghBtnClose').onclick = function () { open = false; win.classList.remove('open'); };
  $('ghBtnSet').onclick = function () { switchBody('ghSet'); };
  $('ghBtnKb').onclick = function () { switchBody('ghKb'); };
  $('ghBtnPend').onclick = function () { switchBody('ghPend'); };
  $('ghBtnClear').onclick = function () {
    if (!confirm('清空对话记录？')) return;
    chatClear(); restoreChat(); renderChips();
  };
  function doSend() { ask(input.value); }
  sendBtn.onclick = doSend;
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing) doSend(); });

  /* ---------------- 启动 ---------------- */
  function loadKbBase() {
    var dir = '';
    try {
      var cs = document.currentScript;
      if (cs && cs.src) dir = cs.src.replace(/[^/\\]*$/, '');
    } catch (e) { }
    var s = document.createElement('script');
    s.src = dir + 'kb-help.js';
    s.onload = function () { if (window.GEO_HELP_KB && window.GEO_HELP_KB.entries) kbBase = window.GEO_HELP_KB; };
    s.onerror = function () { /* 用内置 mini 库 */ };
    document.head.appendChild(s);
  }
  renderChips();
  renderStatus();
  bridgePing();
  setInterval(function () { bridgePing(); }, 60000);
  loadKbBase();
})();
