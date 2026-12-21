/* ==========================================================================
   A股预期差研判看板 · 核心前端逻辑 (零构建依赖原生 JS)
   支持：
   - 6 大视图（预期差雷达 / 基本面预期 / 信息面催化 / 事件潜伏日历 / 行业预期热力 / 预期跟踪本）
   - 原生 SVG 交互式预期差四象限分布图
   - 盘中 JSONP 直连东财实时行情补全
   - 同源静默读取人气榜 data.json，自动点亮「🔥人气共振」徽章
   - 本地预期跟踪本 & 自定义潜伏事件（localStorage + JSON 导入导出）
   - 全局深浅主题与 a-share-hub 双向实时同步
   ========================================================================== */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    THEME: 'ashare_expectation_theme',
    JOURNAL: 'ashare_expectation_journal_v1',
    CUSTOM_EVENTS: 'ashare_expectation_custom_events_v1',
    CHART_COLLAPSED: 'ashare_expectation_chart_collapsed',
  };

  const STATUS_META = {
    watching: { label: '待验证', cls: 'st-watching' },
    strengthening: { label: '强化中', cls: 'st-strengthening' },
    realized: { label: '已兑现', cls: 'st-realized' },
    falsified: { label: '已证伪', cls: 'st-falsified' },
  };

  const NEWS_THEME_RULES = [
    ['AI算力/大模型', /人工智能|AI|大模型|算力|芯片|半导体|GPU|机器人|具身智能|智能终端/],
    ['新能源/电池', /新能源|电池|储能|光伏|风电|氢能|锂电|充电|绿电/],
    ['医药生物', /医药|中医药|创新药|生物|医疗|疫苗|医保|临床/],
    ['汽车/低空', /汽车|智能驾驶|自动驾驶|低空|飞行汽车|无人机|航空|航天/],
    ['消费/内需', /消费|零售|白酒|旅游|文化|影视|老字号|家电|电商/],
    ['材料/制造', /复合材料|新材料|化工|有色|稀土|钢铁|煤炭|高端制造|工业/],
    ['宏观/政策', /央行|美联储|CPI|PPI|PMI|GDP|LPR|社融|利率|降息|财政|经济会议|发改委|工信部|商务部|证监会/],
    ['金融/资本', /资本市场|金融|券商|银行|保险|跨境|数字货币|外汇/],
  ];

  function inferNewsThemes(text) {
    const out = [];
    for (const [label, re] of NEWS_THEME_RULES) {
      if (re.test(text)) out.push(label);
      if (out.length >= 2) break;
    }
    return out.length ? out : ['综合快讯'];
  }

  const $ = (id) => document.getElementById(id);

  const state = {
    data: null,
    hotMap: new Map(),      // code -> { rank, score, pct }
    liveQuotes: new Map(),  // code -> { price, pct, pct_20d, pe_ttm }
    activeTab: 'radar',
    radarFilter: 'all',
    radarSearch: '',
    selectedIndustry: '',
    sortKey: 'expectation_score',
    sortDir: 'desc',
    expandedCode: '',

    fundSub: 'earnings',
    fundSearch: '',
    fundQuick: 'all',

    catSub: 'announcements',
    catSearch: '',
    catQuick: 'all',

    calFilter: 'all',
    indSort: 'heat_score',

    journal: loadJson(STORAGE_KEYS.JOURNAL, []),
    customEvents: loadJson(STORAGE_KEYS.CUSTOM_EVENTS, []),
    editingJournalId: null,

    autoRefresh: true,
    countdown: 300,
    timerId: null,
    jsonpSeq: 0,
    toastTimer: null,
    liveQuoteUpdatedAt: '',
    liveQuoteSource: '',
    liveNewsUpdatedAt: '',
    isRefreshingQuotes: false,
    isRefreshingNews: false,
  };

  /* ========================================================================
     通用工具
     ======================================================================== */
  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch (e) {
      // ignore
    }
    return fallback;
  }

  function saveJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (e) {
      // ignore
    }
  }

  function fmtPct(v) {
    if (v == null || !Number.isFinite(Number(v))) return '--';
    const n = Number(v);
    return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
  }

  function pctCls(v) {
    if (v == null || !Number.isFinite(Number(v))) return 'text-muted';
    const n = Number(v);
    return n > 0 ? 'text-up' : n < 0 ? 'text-down' : 'text-muted';
  }

  function fmtNum(v, digits = 2) {
    if (v == null || !Number.isFinite(Number(v))) return '--';
    return Number(v).toFixed(digits);
  }

  function normalizeInputCode(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (/^(SH|SZ|BJ)\d{6}$/.test(s)) return s;
    const m = s.match(/(\d{6})/);
    if (!m) return s;
    const d = m[1];
    if (d.startsWith('60') || d.startsWith('68')) return `SH${d}`;
    if (d.startsWith('00') || d.startsWith('30')) return `SZ${d}`;
    return `BJ${d}`;
  }

  function codeToSecid(code) {
    const norm = normalizeInputCode(code);
    return norm.startsWith('SH') ? `1.${norm.slice(2)}` : `0.${norm.slice(2)}`;
  }

  function daysUntil(dateStr) {
    if (!dateStr) return null;
    const target = new Date(`${dateStr.slice(0, 10)}T00:00:00+08:00`);
    if (Number.isNaN(target.getTime())) return null;
    const now = new Date();
    const bjNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
    bjNow.setHours(0, 0, 0, 0);
    return Math.round((target.getTime() - bjNow.getTime()) / 86400000);
  }

  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('is-show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove('is-show'), 2300);
  }

  function getStockQuote(s) {
    const live = state.liveQuotes.get(s.code);
    if (!live) return s;
    return {
      ...s,
      price: live.price ?? s.price,
      pct: live.pct ?? s.pct,
      pct_20d: live.pct_20d ?? s.pct_20d,
      turnover: live.turnover ?? s.turnover,
      pe_ttm: live.pe_ttm ?? s.pe_ttm,
      pb: live.pb ?? s.pb,
      mv_yi: live.mv_yi ?? s.mv_yi,
    };
  }

  /* ========================================================================
     深浅主题切换与 Hub 联动
     ======================================================================== */
  function applyTheme(theme, persist = true) {
    document.documentElement.setAttribute('data-theme', theme);
    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEYS.THEME, theme);
      } catch (e) {
        // ignore
      }
    }
    if (state.data) renderScatterChart();
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    applyTheme(next, true);
    showToast(next === 'dark' ? '已切换深色终端模式' : '已切换浅色明亮模式');
  }

  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'ASHARE_HUB_THEME' && (e.data.theme === 'dark' || e.data.theme === 'light')) {
      applyTheme(e.data.theme, true);
    }
  });

  /* ========================================================================
     数据加载（data.json + 兜底 + 跨看板人气榜联动 + JSONP 实时行情）
     ======================================================================== */
  async function loadSnapshot(showFeedback = false) {
    const refreshIcon = $('refreshBtn') && $('refreshBtn').querySelector('.icon-spin-target');
    if (refreshIcon) refreshIcon.classList.add('is-spinning');

    let payload = null;
    let sourceLabel = '在线快照';
    try {
      const resp = await fetch(`./data.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      payload = await resp.json();
    } catch (err) {
      if (window.__EXPECTATION_FALLBACK__) {
        payload = window.__EXPECTATION_FALLBACK__;
        sourceLabel = '本地兜底快照';
      } else {
        showToast('数据加载失败，请先运行 fetch_expectation.py 生成 data.json');
      }
    } finally {
      if (refreshIcon) setTimeout(() => refreshIcon.classList.remove('is-spinning'), 450);
    }

    if (!payload) return;
    state.data = payload;
    updateHeaderAndKpis(sourceLabel);
    renderAll();

    // 异步联动人气榜、腾讯秒刷全池实时行情、免 Token 拉取最新 7x24 快讯
    loadHotRanksLinkage();
    refreshLiveQuotes(false);
    refreshLiveFastNews(false);

    if (showFeedback) {
      showToast(`已重载预期快照（共 ${(payload.stocks || []).length} 只标的）`);
    }
  }

  async function loadHotRanksLinkage() {
    const badgeEl = $('hotSyncStatus');
    const candidates = ['../a-share-hot-ranks/data.json', '/a-share-hot-ranks/data.json'];
    for (const url of candidates) {
      try {
        const resp = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
        if (!resp.ok) continue;
        const hotData = await resp.json();
        const list = hotData.composite || hotData.stocks || [];
        if (!Array.isArray(list) || list.length === 0) continue;

        state.hotMap.clear();
        list.forEach((item, idx) => {
          const code = normalizeInputCode(item.code || item.symbol || '');
          if (code) {
            state.hotMap.set(code, {
              rank: item.rank || idx + 1,
              score: item.heat_score ?? item.score ?? null,
              pct: item.pct ?? null,
            });
          }
        });

        const matchedCnt = (state.data && state.data.stocks || []).filter((s) => state.hotMap.has(s.code)).length;
        if (badgeEl) {
          badgeEl.textContent = `人气榜联动成功 · ${matchedCnt} 只共振`;
        }
        renderRadarTable();
        return;
      } catch (e) {
        // try next
      }
    }
    if (badgeEl) {
      badgeEl.textContent = '独立运行模式（未检测到同源人气榜）';
    }
  }

  function fetchJsonp(url, cbParam = 'cb', timeoutMs = 9000) {
    return new Promise((resolve, reject) => {
      const cbName = `__exp_em_${Date.now()}_${++state.jsonpSeq}`;
      const sep = url.includes('?') ? '&' : '?';
      const script = document.createElement('script');
      script.async = true;
      script.referrerPolicy = 'no-referrer';
      let done = false;

      const cleanup = () => {
        clearTimeout(timer);
        try { delete window[cbName]; } catch (e) { window[cbName] = undefined; }
        if (script.parentNode) script.parentNode.removeChild(script);
      };

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('timeout'));
      }, timeoutMs);

      window[cbName] = (data) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(data);
      };

      script.onerror = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('error'));
      };

      script.src = `${url}${sep}${cbParam}=${cbName}&_=${Date.now()}`;
      document.head.appendChild(script);
    });
  }

  function loadGtimgBatch(codes, timeoutMs = 6000) {
    return new Promise((resolve) => {
      if (!codes.length) {
        resolve(0);
        return;
      }
      const syms = codes.map((c) => c.toLowerCase());
      const script = document.createElement('script');
      script.async = true;
      script.charset = 'gbk';
      script.referrerPolicy = 'no-referrer';
      let done = false;

      const cleanup = () => {
        clearTimeout(timer);
        if (script.parentNode) script.parentNode.removeChild(script);
      };

      const finish = (ok) => {
        if (done) return;
        done = true;
        cleanup();
        let count = 0;
        if (ok) {
          syms.forEach((sym, idx) => {
            const varName = `v_${sym}`;
            const raw = window[varName];
            if (typeof raw === 'string' && raw.includes('~')) {
              const parts = raw.split('~');
              if (parts.length >= 47) {
                const toN = (v) => {
                  const n = Number(v);
                  return v !== '' && Number.isFinite(n) ? n : null;
                };
                const code = codes[idx];
                const prev = state.liveQuotes.get(code) || {};
                const price = toN(parts[3]);
                const pct = toN(parts[32]);
                const turnover = toN(parts[38]);
                const peTtm = toN(parts[39]);
                const mvYi = toN(parts[45]);
                const pb = toN(parts[46]);
                if (price != null && price > 0) {
                  state.liveQuotes.set(code, {
                    ...prev,
                    price,
                    pct,
                    turnover,
                    pe_ttm: peTtm,
                    pb,
                    mv_yi: mvYi != null ? Math.round(mvYi * 10) / 10 : prev.mv_yi,
                  });
                  count++;
                }
              }
            }
          });
        }
        resolve(count);
      };

      const timer = setTimeout(() => finish(false), timeoutMs);
      script.onload = () => finish(true);
      script.onerror = () => finish(false);
      script.src = `https://qt.gtimg.cn/q=${syms.join(',')}&_=${Date.now()}`;
      document.head.appendChild(script);
    });
  }

  async function loadEastmoneyFallbackBatch(codes) {
    let count = 0;
    const batchSize = 40;
    for (let i = 0; i < codes.length; i += batchSize) {
      const batch = codes.slice(i, i + batchSize);
      const secids = batch.map(codeToSecid).join(',');
      const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f2,f3,f8,f9,f12,f20,f23,f110,f115&secids=${encodeURIComponent(secids)}`;
      try {
        const res = await fetchJsonp(url, 'cb', 5000);
        const diff = (res && res.data && res.data.diff) || [];
        diff.forEach((row) => {
          const digits = String(row.f12 || '').trim();
          if (!digits) return;
          const code = normalizeInputCode(digits);
          const mv = Number(row.f20);
          const prev = state.liveQuotes.get(code) || {};
          state.liveQuotes.set(code, {
            ...prev,
            price: Number.isFinite(Number(row.f2)) ? Number(row.f2) : prev.price,
            pct: Number.isFinite(Number(row.f3)) ? Number(row.f3) : prev.pct,
            turnover: Number.isFinite(Number(row.f8)) ? Number(row.f8) : prev.turnover,
            pct_20d: Number.isFinite(Number(row.f110)) ? Number(row.f110) : prev.pct_20d,
            pe_ttm: Number.isFinite(Number(row.f115)) ? Number(row.f115) : (Number.isFinite(Number(row.f9)) ? Number(row.f9) : prev.pe_ttm),
            pb: Number.isFinite(Number(row.f23)) ? Number(row.f23) : prev.pb,
            mv_yi: Number.isFinite(mv) && mv > 0 ? Math.round((mv / 1e8) * 10) / 10 : prev.mv_yi,
          });
          count++;
        });
      } catch (e) {
        break; // 东财限流即刻停止，避免等待
      }
    }
    return count;
  }

  async function refreshLiveQuotes(manual = false) {
    if (!state.data || state.isRefreshingQuotes) return;
    state.isRefreshingQuotes = true;

    const btn = $('liveQuoteBtn');
    const labelEl = $('liveQuoteLabel');
    const statusEl = $('liveQuoteStatus');
    const t0 = performance.now();

    if (btn) btn.classList.add('is-busy');
    if (manual && labelEl) labelEl.textContent = '秒刷中…';
    if (statusEl && manual) statusEl.textContent = '正在直连腾讯刷新全池行情…';

    // 全池所有预期标的（320只）+ 个人跟踪本所有标的
    const codeSet = new Set();
    (state.data.stocks || []).forEach((s) => codeSet.add(s.code));
    state.journal.forEach((j) => codeSet.add(normalizeInputCode(j.code)));
    const codes = Array.from(codeSet).filter(Boolean);

    let updated = 0;
    let sourceName = '腾讯直连';

    try {
      // 1) 主力：腾讯财经并行批拉（每批 60 只，6 批并发约 0.4s 全池刷完）
      const chunks = [];
      for (let i = 0; i < codes.length; i += 60) {
        chunks.push(codes.slice(i, i + 60));
      }
      const counts = await Promise.all(chunks.map((chunk) => loadGtimgBatch(chunk, 6500)));
      updated = counts.reduce((acc, n) => acc + n, 0);

      // 2) 备选兜底：若腾讯失败则降级东财 JSONP
      if (updated === 0) {
        sourceName = '东财备用';
        updated = await loadEastmoneyFallbackBatch(codes.slice(0, 120));
      }
    } finally {
      state.isRefreshingQuotes = false;
      if (btn) btn.classList.remove('is-busy');
      if (labelEl) labelEl.textContent = '刷新行情';
    }

    const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
    const nowStr = new Date().toTimeString().slice(0, 8);

    if (updated > 0) {
      state.liveQuoteUpdatedAt = nowStr;
      state.liveQuoteSource = sourceName;
      if (statusEl) {
        statusEl.textContent = `⚡ 行情实时 ${nowStr}（${sourceName} · ${updated}只）`;
        statusEl.classList.add('is-fresh');
      }
      renderScatterChart();
      renderRadarTable();
      if (state.activeTab === 'journal') renderJournal();
      if (manual) {
        showToast(`实时行情已刷新：${updated} 只标的（${sourceName} · ${elapsedSec}s）`);
        // 手动点刷新时也顺带拉一次最新 7x24 电报
        refreshLiveFastNews(false);
      }
    } else {
      if (statusEl) {
        statusEl.textContent = '使用快照行情（直连暂不可达）';
        statusEl.classList.remove('is-fresh');
      }
      if (manual) showToast('实时行情暂不可达，继续展示快照数据');
    }
  }

  async function refreshLiveFastNews(manual = false) {
    if (!state.data || state.isRefreshingNews) return;
    state.isRefreshingNews = true;
    const btn = $('liveNewsBtn');
    if (btn && manual) btn.textContent = '拉取中…';

    const baseUrl = `https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=35&req_trace=${Date.now()}`;
    let payload = null;
    try {
      const resp = await fetch(baseUrl, { cache: 'no-store' });
      if (resp.ok) payload = await resp.json();
    } catch (e) {
      // CORS 受限时自动回退 JSONP (callback=)
      try {
        payload = await fetchJsonp(baseUrl, 'callback', 7000);
      } catch (e2) {
        payload = null;
      }
    } finally {
      state.isRefreshingNews = false;
      if (btn) btn.textContent = '⚡ 实时拉取电报';
    }

    const list = payload && payload.data && payload.data.fastNewsList;
    if (Array.isArray(list) && list.length > 0) {
      const mapped = list.map((r) => {
        const title = String(r.title || '').trim();
        const summary = String(r.summary || '').trim();
        const isRed = String(r.titleColor || '0') !== '0' && String(r.titleColor || '') !== '';
        return {
          id: String(r.code || ''),
          time: String(r.showTime || ''),
          title: title || summary.slice(0, 46),
          summary,
          is_red: isRed,
          themes: inferNewsThemes(`${title} ${summary}`),
        };
      }).filter((x) => x.title || x.summary);

      if (mapped.length > 0) {
        state.data.fast_news = mapped;
        state.liveNewsUpdatedAt = new Date().toTimeString().slice(0, 8);
        if ($('subCntNews')) $('subCntNews').textContent = mapped.length;
        if (state.activeTab === 'catalysts' && state.catSub === 'news') {
          renderCatalysts();
        }
        if (manual) {
          showToast(`已直连拉取最新 ${mapped.length} 条 7×24 重磅电报（最新 ${mapped[0].time.slice(11, 19) || ''}）`);
        }
        return;
      }
    }
    if (manual) showToast('实时电报接口暂不可达，继续显示快照电报');
  }

  /* ========================================================================
     顶栏状态与 KPI 更新
     ======================================================================== */
  function updateHeaderAndKpis(sourceLabel) {
    const d = state.data;
    const meta = d.meta || {};
    const kpi = d.kpi || {};

    const liveBadge = $('liveBadge');
    if (liveBadge) {
      liveBadge.textContent = sourceLabel;
      liveBadge.classList.toggle('is-warn', (meta.sources_ok || 0) < (meta.sources_total || 10));
    }
    if ($('metaGenerated')) $('metaGenerated').textContent = `快照 ${meta.generated_at || '--'}`;
    if ($('metaNote')) $('metaNote').textContent = meta.note || '';
    if ($('pageRefreshTime')) {
      const now = new Date();
      $('pageRefreshTime').textContent = `重载 ${now.toTimeString().slice(0, 8)}`;
    }

    // Tab 徽章
    if ($('badgeRadar')) $('badgeRadar').textContent = (d.stocks || []).length;
    if ($('badgeFundamentals')) $('badgeFundamentals').textContent = (d.earnings_feed || []).length + (d.stock_reports || []).length;
    if ($('badgeCatalysts')) $('badgeCatalysts').textContent = (d.announcements || []).length + (d.org_surveys || []).length;
    if ($('badgeCalendar')) $('badgeCalendar').textContent = (d.calendar_events || []).length + state.customEvents.length;
    if ($('badgeIndustries')) $('badgeIndustries').textContent = (d.industries || []).length;
    if ($('badgeJournal')) $('badgeJournal').textContent = state.journal.length;

    // 7 项 KPI
    if ($('kpiGoldGap')) $('kpiGoldGap').textContent = kpi.gold_gap ?? 0;
    if ($('kpiResonance')) $('kpiResonance').textContent = kpi.main_resonance ?? 0;
    if ($('kpiDualEngine')) $('kpiDualEngine').textContent = kpi.dual_engine ?? 0;
    if ($('kpiFundCount')) $('kpiFundCount').textContent = `${kpi.pos_earnings ?? 0} / ${kpi.report_highlights ?? 0}`;
    if ($('kpiCatCount')) $('kpiCatCount').textContent = `${kpi.pos_announcements ?? 0} / ${kpi.survey_stocks ?? 0}`;
    if ($('kpiNearEvents')) $('kpiNearEvents').textContent = kpi.near_events ?? 0;
    if ($('kpiRiskCount')) $('kpiRiskCount').textContent = kpi.risk_warnings ?? 0;

    // 子 Tab 计数
    if ($('subCntEarnings')) $('subCntEarnings').textContent = (d.earnings_feed || []).length;
    if ($('subCntReports')) $('subCntReports').textContent = (d.stock_reports || []).length;
    if ($('subCntIndReports')) $('subCntIndReports').textContent = (d.industry_reports || []).length;
    if ($('subCntAnn')) $('subCntAnn').textContent = (d.announcements || []).length;
    if ($('subCntSurvey')) $('subCntSurvey').textContent = (d.org_surveys || []).length;
    if ($('subCntNews')) $('subCntNews').textContent = (d.fast_news || []).length;
    if ($('subCntRisk')) $('subCntRisk').textContent = (d.unlocks || []).length + (d.holder_changes || []).filter((h) => h.direction === '减持').length;
  }

  /* ========================================================================
     视图 1：预期差四象限 SVG 图 + 主表
     ======================================================================== */
  function getFilteredRadarStocks() {
    if (!state.data) return [];
    const trackedSet = new Set(state.journal.map((j) => normalizeInputCode(j.code)));
    const kw = state.radarSearch.trim().toLowerCase();

    let rows = (state.data.stocks || []).map(getStockQuote);

    if (state.selectedIndustry) {
      rows = rows.filter((s) => s.industry === state.selectedIndustry);
    }

    if (kw) {
      rows = rows.filter((s) => {
        const hay = `${s.code} ${s.name} ${s.industry} ${s.core_thesis} ${(s.fund_tags || []).join(' ')} ${(s.cat_tags || []).join(' ')} ${(s.risk_tags || []).join(' ')}`.toLowerCase();
        return hay.includes(kw);
      });
    }

    switch (state.radarFilter) {
      case 'gold_gap':
        rows = rows.filter((s) => s.quadrant === 'gold_gap');
        break;
      case 'main_resonance':
        rows = rows.filter((s) => s.quadrant === 'main_resonance');
        break;
      case 'dual_engine':
        rows = rows.filter((s) => s.dual_engine);
        break;
      case 'earnings_pos':
        rows = rows.filter((s) => s.signals && s.signals.earnings && s.signals.earnings.direction === 'positive');
        break;
      case 'report_hot':
        rows = rows.filter((s) => s.signals && ((s.signals.first_coverage || 0) > 0 || (s.signals.rating_upgrade || 0) > 0));
        break;
      case 'survey_hot':
        rows = rows.filter((s) => s.signals && s.signals.survey && s.signals.survey.org_count >= 5);
        break;
      case 'ann_pos':
        rows = rows.filter((s) => s.signals && (s.signals.announcements || []).some((a) => a.direction === 'positive'));
        break;
      case 'hot_sync':
        rows = rows.filter((s) => state.hotMap.has(s.code));
        break;
      case 'risk_watch':
        rows = rows.filter((s) => s.has_risk || s.quadrant === 'risk_watch');
        break;
      case 'tracked':
        rows = rows.filter((s) => trackedSet.has(s.code));
        break;
      default:
        break;
    }

    const key = state.sortKey;
    const dir = state.sortDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return (Number(va) - Number(vb)) * dir;
    });

    return rows;
  }

  function renderScatterChart() {
    const svg = $('scatterSvg');
    if (!svg || !state.data) return;
    const rows = getFilteredRadarStocks().slice(0, 140);

    const W = 920;
    const H = 264;
    const pad = { l: 48, r: 22, t: 18, b: 32 };
    const pw = W - pad.l - pad.r;
    const ph = H - pad.t - pad.b;

    // X 轴范围：20日涨跌幅 [-25%, +45%]；Y 轴：综合预期分 [0, 100]
    const xMin = -25;
    const xMax = 45;
    const yMin = 0;
    const yMax = 100;

    const mapX = (v) => pad.l + ((Math.max(xMin, Math.min(xMax, v)) - xMin) / (xMax - xMin)) * pw;
    const mapY = (v) => pad.t + ph - ((Math.max(yMin, Math.min(yMax, v)) - yMin) / (yMax - yMin)) * ph;

    const splitX = mapX(12); // 20日涨幅 12% 分界线
    const splitY = mapY(36); // 综合预期分 36 分界线

    const isDark = document.documentElement.getAttribute('data-theme') !== 'light';
    const gridColor = isDark ? 'rgba(148,163,184,0.13)' : 'rgba(15,23,42,0.08)';
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const quadColors = {
      gold_gap: isDark ? '#34d399' : '#059669',
      main_resonance: isDark ? '#ff5868' : '#dc2626',
      sprouting: isDark ? '#60a5fa' : '#2563eb',
      risk_watch: isDark ? '#fb923c' : '#ea580c',
    };

    const parts = [];
    // 四象限柔光底色
    parts.push(`<rect x="${pad.l}" y="${pad.t}" width="${splitX - pad.l}" height="${splitY - pad.t}" fill="rgba(16,185,129,${isDark ? '0.09' : '0.07'})" />`);
    parts.push(`<rect x="${splitX}" y="${pad.t}" width="${W - pad.r - splitX}" height="${splitY - pad.t}" fill="rgba(239,68,68,${isDark ? '0.08' : '0.06'})" />`);

    // 象限文字水印
    parts.push(`<text x="${pad.l + 10}" y="${pad.t + 18}" fill="${quadColors.gold_gap}" font-size="11.5" font-weight="700" opacity="0.9">🟢 黄金预期差（高预期 · 低定价潜伏区）</text>`);
    parts.push(`<text x="${splitX + 10}" y="${pad.t + 18}" fill="${quadColors.main_resonance}" font-size="11.5" font-weight="700" opacity="0.9">🔥 主升共振区（强逻辑 · 已定价）</text>`);
    parts.push(`<text x="${pad.l + 10}" y="${H - pad.b - 8}" fill="${textColor}" font-size="11" opacity="0.72">🧊 预期萌芽 / 低位观察区</text>`);
    parts.push(`<text x="${splitX + 10}" y="${H - pad.b - 8}" fill="${quadColors.risk_watch}" font-size="11" opacity="0.78">⚠️ 弱预期高定价 / 排雷区</text>`);

    // 网格与刻度
    [-20, -10, 0, 12, 25, 40].forEach((xv) => {
      const x = mapX(xv);
      const isSplit = xv === 12;
      parts.push(`<line x1="${x}" y1="${pad.t}" x2="${x}" y2="${H - pad.b}" stroke="${isSplit ? quadColors.gold_gap : gridColor}" stroke-dasharray="${isSplit ? '4 4' : ''}" stroke-width="${isSplit ? 1.2 : 1}" />`);
      parts.push(`<text x="${x}" y="${H - 12}" text-anchor="middle" fill="${textColor}" font-size="10.5">${xv > 0 ? '+' : ''}${xv}%</text>`);
    });
    [20, 36, 60, 80].forEach((yv) => {
      const y = mapY(yv);
      const isSplit = yv === 36;
      parts.push(`<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="${isSplit ? quadColors.gold_gap : gridColor}" stroke-dasharray="${isSplit ? '4 4' : ''}" stroke-width="${isSplit ? 1.2 : 1}" />`);
      parts.push(`<text x="${pad.l - 8}" y="${y + 4}" text-anchor="end" fill="${textColor}" font-size="10.5">${yv}</text>`);
    });

    // 轴标题
    parts.push(`<text x="${pad.l + pw / 2}" y="${H - 1}" text-anchor="middle" fill="${textColor}" font-size="10.5">← 低位未涨 | 近 20 日涨跌幅（%） | 强势已涨 →</text>`);

    // 绘制散点（黄金预期差与双引擎更大更醒目）
    rows.forEach((s) => {
      const xVal = s.pct_20d != null ? s.pct_20d : (s.pct || 0);
      const cx = mapX(xVal);
      const cy = mapY(s.expectation_score);
      const color = quadColors[s.quadrant] || quadColors.sprouting;
      const r = s.dual_engine ? 6.5 : (s.quadrant === 'gold_gap' || s.quadrant === 'main_resonance' ? 5.2 : 4);
      const stroke = s.dual_engine ? '#fbbf24' : (isDark ? '#0f172a' : '#ffffff');
      parts.push(
        `<circle class="scatter-point" data-code="${esc(s.code)}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${color}" fill-opacity="0.82" stroke="${stroke}" stroke-width="${s.dual_engine ? 1.8 : 1}" />`
      );
      // 给最高预期差与双引擎标的直接标注简称
      if (s.dual_engine || (s.expectation_score >= 48 && s.quadrant !== 'risk_watch')) {
        parts.push(
          `<text x="${(cx + 8).toFixed(1)}" y="${(cy + 3.5).toFixed(1)}" fill="${isDark ? '#e2e8f0' : '#1e293b'}" font-size="10.5" font-weight="600" pointer-events="none">${esc(s.name)}</text>`
        );
      }
    });

    svg.innerHTML = parts.join('');

    // 绑定悬浮与点击事件
    const tooltip = $('scatterTooltip');
    const wrap = $('scatterWrap');
    const stockByCode = new Map(rows.map((s) => [s.code, s]));

    svg.querySelectorAll('.scatter-point').forEach((pt) => {
      pt.addEventListener('mouseenter', (ev) => {
        const s = stockByCode.get(pt.dataset.code);
        if (!s || !tooltip || !wrap) return;
        tooltip.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;">
            <strong>${esc(s.name)} <span class="num text-muted">${esc(s.code)}</span></strong>
            <span class="quad-pill quad-${esc(s.quadrant)}">${esc(s.quadrant_label)}</span>
          </div>
          <div style="font-size:11.5px;margin-bottom:4px;">${esc(s.core_thesis)}</div>
          <div class="num" style="display:flex;gap:10px;font-size:11.5px;color:var(--text-secondary);">
            <span>综合分 <b>${s.expectation_score}</b></span>
            <span>基本面 ${s.fundamental_score}</span>
            <span>信息面 ${s.catalyst_score}</span>
          </div>
          <div class="num" style="display:flex;gap:10px;font-size:11.5px;margin-top:2px;">
            <span>20日 <b class="${pctCls(s.pct_20d)}">${fmtPct(s.pct_20d)}</b></span>
            <span>今日 <b class="${pctCls(s.pct)}">${fmtPct(s.pct)}</b></span>
            <span>${esc(s.industry)}</span>
          </div>
        `;
        tooltip.hidden = false;
        const rect = wrap.getBoundingClientRect();
        let left = ev.clientX - rect.left + 14;
        let top = ev.clientY - rect.top - 12;
        if (left + 260 > rect.width) left = Math.max(8, left - 275);
        if (top + 110 > rect.height) top = Math.max(8, top - 105);
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
      });

      pt.addEventListener('mouseleave', () => {
        if (tooltip) tooltip.hidden = true;
      });

      pt.addEventListener('click', () => {
        const code = pt.dataset.code;
        state.expandedCode = code;
        renderRadarTable();
        const tr = document.querySelector(`tr.stock-row[data-code="${code}"]`);
        if (tr) tr.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    });
  }

  function renderDetailPanel(s) {
    const sig = s.signals || {};
    const ea = sig.earnings;
    const reps = sig.reports || [];
    const sv = sig.survey;
    const anns = sig.announcements || [];
    const hcs = sig.holder_changes || [];
    const ul = sig.unlock;

    // 1. 基本面证据
    const fundLines = [];
    if (ea) {
      const ampStr = ea.amp_mid != null ? `（同比中枢 ${ea.amp_mid > 0 ? '+' : ''}${ea.amp_mid}%）` : '';
      fundLines.push(`<li><strong>${esc(ea.source_kind)} · ${esc(ea.predict_type)}${ampStr}</strong><div class="text-muted">${esc(ea.content || ea.reason || '')}（${esc(ea.notice_date)}）</div></li>`);
    }
    reps.forEach((r) => {
      const epsTxt = (r.eps_this != null || r.eps_next != null)
        ? ` · 预测EPS ${r.eps_this ?? '-'} → ${r.eps_next ?? '-'}${r.eps_growth != null ? ` (${r.eps_growth > 0 ? '+' : ''}${r.eps_growth}%)` : ''}`
        : '';
      const rcBadge = r.rating_change ? `[${r.rating_change}]` : '';
      fundLines.push(`<li><a href="${esc(r.url || '#')}" target="_blank" rel="noopener noreferrer">${esc(r.org)} ${esc(rcBadge)}${esc(r.rating)}：${esc(r.title)}</a><div class="text-muted num">${esc(r.publish_date)}${esc(epsTxt)}</div></li>`);
    });

    // 2. 信息面催化证据
    const catLines = [];
    anns.filter((a) => a.direction === 'positive').forEach((a) => {
      catLines.push(`<li><span class="grade-badge grade-${esc(a.grade)}">${esc(a.grade)}</span> <a href="${esc(a.url || '#')}" target="_blank" rel="noopener noreferrer">${esc(a.title)}</a><div class="text-muted num">${esc(a.category)} · ${esc(a.notice_date)}</div></li>`);
    });
    if (sv) {
      catLines.push(`<li><strong>近期获 ${sv.org_count} 家机构调研（${sv.session_count} 批次 · 最近 ${esc(sv.latest_date)}）</strong><div class="text-muted">代表机构：${esc((sv.sample_orgs || []).slice(0, 6).join('、') || '机构调研')}</div></li>`);
    }
    hcs.filter((h) => h.direction === '增持').forEach((h) => {
      catLines.push(`<li><strong>股东增持</strong>：${esc(h.holder)} 增持 ${h.change_wan ?? '--'} 万股 <span class="text-muted num">(${esc(h.notice_date)})</span></li>`);
    });

    // 3. 估值与风控排雷
    const riskLines = [];
    riskLines.push(`<li>估值体检：<strong>${esc(s.val_label)}</strong> · PE-TTM <span class="num">${fmtNum(s.pe_ttm, 1)}</span>${s.fwd_pe != null ? ` · 前瞻PE <span class="num">${fmtNum(s.fwd_pe, 1)}</span>` : ''} · PB <span class="num">${fmtNum(s.pb, 2)}</span> · 总市值 <span class="num">${s.mv_yi != null ? `${s.mv_yi}亿` : '--'}</span></li>`);
    riskLines.push(`<li>阶段定价：5日 <b class="num ${pctCls(s.pct_5d)}">${fmtPct(s.pct_5d)}</b> · 20日 <b class="num ${pctCls(s.pct_20d)}">${fmtPct(s.pct_20d)}</b> · 60日 <b class="num ${pctCls(s.pct_60d)}">${fmtPct(s.pct_60d)}</b></li>`);
    if (ul) {
      riskLines.push(`<li class="text-warn"><strong>⚠️ 限售解禁排雷</strong>：${esc(ul.free_date)}（${ul.days_left}天后）解禁约 ${ul.cap_yi ?? '--'} 亿元（占比 ${ul.ratio_pct ?? '--'}%）</li>`);
    }
    anns.filter((a) => a.direction === 'negative').forEach((a) => {
      riskLines.push(`<li class="text-warn"><strong>⚠️ ${esc(a.category)}</strong>：<a href="${esc(a.url || '#')}" target="_blank" rel="noopener noreferrer">${esc(a.title)}</a></li>`);
    });
    hcs.filter((h) => h.direction === '减持').forEach((h) => {
      riskLines.push(`<li class="text-warn"><strong>⚠️ 股东减持</strong>：${esc(h.holder)} 减持 ${h.change_wan ?? '--'} 万股 (${esc(h.notice_date)})</li>`);
    });

    const emCode = s.code.toLowerCase();
    const digits = s.code.slice(2);

    return `
      <tr class="detail-row">
        <td colspan="10">
          <div class="detail-wrap">
            <div class="detail-box">
              <h4><span>基本面预期证据链</span><span class="num text-accent">${s.fundamental_score} / 55</span></h4>
              ${fundLines.length ? `<ul class="detail-list">${fundLines.join('')}</ul>` : '<div class="detail-empty">暂无近期业绩预告或券商研报更新</div>'}
            </div>
            <div class="detail-box">
              <h4><span>信息面催化证据链</span><span class="num text-gold">${s.catalyst_score} / 55</span></h4>
              ${catLines.length ? `<ul class="detail-list">${catLines.join('')}</ul>` : '<div class="detail-empty">暂无近期重大利好公告、机构调研或增持</div>'}
            </div>
            <div class="detail-box">
              <h4><span>估值安全垫 & 排雷体检</span><span class="${s.has_risk ? 'text-warn' : 'text-emerald'}">${s.has_risk ? '存在风险项' : '暂无重雷'}</span></h4>
              <ul class="detail-list">${riskLines.join('')}</ul>
            </div>
            <div class="detail-footer">
              <div class="ext-links">
                <a class="ext-link" href="https://quote.eastmoney.com/${esc(emCode)}.html" target="_blank" rel="noopener noreferrer">东方财富行情 ↗</a>
                <a class="ext-link" href="https://emweb.securities.eastmoney.com/pc_hsf10/pages/index.html?type=web&code=${esc(s.code)}" target="_blank" rel="noopener noreferrer">东财 F10 财务 ↗</a>
                <a class="ext-link" href="https://stockpage.10jqka.com.cn/${esc(digits)}/" target="_blank" rel="noopener noreferrer">同花顺 F10 ↗</a>
                <a class="ext-link" href="https://xueqiu.com/S/${esc(s.code)}" target="_blank" rel="noopener noreferrer">雪球讨论 ↗</a>
              </div>
              <button class="btn-primary-sm" type="button" data-open-track="${esc(s.code)}">★ 加入预期跟踪本（记录假设与证伪条件）</button>
            </div>
          </div>
        </td>
      </tr>
    `;
  }

  function renderRadarTable() {
    const tbody = $('radarTbody');
    if (!tbody || !state.data) return;

    const rows = getFilteredRadarStocks();
    const trackedSet = new Set(state.journal.map((j) => normalizeInputCode(j.code)));
    if ($('radarCountInfo')) {
      $('radarCountInfo').textContent = `当前筛选 ${rows.length} 只标的（全池 ${(state.data.stocks || []).length} 只）`;
    }

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="10"><div class="empty-state">当前筛选条件下暂无匹配标的，请尝试切换胶囊筛选或清空搜索关键词。</div></td></tr>`;
      return;
    }

    const html = [];
    rows.forEach((s, i) => {
      const isExp = state.expandedCode === s.code;
      const isTracked = trackedSet.has(s.code);
      const hotInfo = state.hotMap.get(s.code);
      const tagsHtml = [
        ...(s.fund_tags || []).map((t) => `<span class="tag tag-fund">${esc(t)}</span>`),
        ...(s.cat_tags || []).map((t) => `<span class="tag tag-cat">${esc(t)}</span>`),
        ...(s.risk_tags || []).map((t) => `<span class="tag tag-risk">⚠️ ${esc(t)}</span>`),
      ].join('');

      html.push(`
        <tr class="stock-row ${isExp ? 'is-expanded' : ''}" data-code="${esc(s.code)}">
          <td><span class="rank-num num ${i < 3 ? 'top3' : ''}">${i + 1}</span></td>
          <td>
            <div class="stock-cell-main">
              <span class="stock-name">${esc(s.name)}</span>
              <span class="stock-code num">${esc(s.code.slice(2))}</span>
              ${hotInfo ? `<span class="hot-sync-badge" title="同步登上人气榜综合第 ${hotInfo.rank} 名">🔥人气#${hotInfo.rank}</span>` : ''}
            </div>
            <div class="stock-subline">
              <span class="ind-badge">${esc(s.industry)}</span>
              <span class="num">${esc(s.latest_date)}</span>
            </div>
          </td>
          <td><span class="quad-pill quad-${esc(s.quadrant)}">${esc(s.quadrant_label)}</span></td>
          <td>
            <div class="score-box">
              <div class="score-head">
                <span class="score-val num">${s.expectation_score.toFixed(1)}</span>
                ${s.dual_engine ? '<span class="dual-tag">双引擎</span>' : ''}
              </div>
              <div class="score-bar"><div class="score-fill" style="width:${Math.min(100, s.expectation_score)}%"></div></div>
            </div>
          </td>
          <td>
            <div class="engine-bars num">
              <div class="eb-row"><span class="eb-label">基本</span><div class="eb-track"><div class="eb-fill-f" style="width:${Math.min(100, (s.fundamental_score / 55) * 100)}%"></div></div><span class="eb-num">${Math.round(s.fundamental_score)}</span></div>
              <div class="eb-row"><span class="eb-label">信息</span><div class="eb-track"><div class="eb-fill-c" style="width:${Math.min(100, (s.catalyst_score / 55) * 100)}%"></div></div><span class="eb-num">${Math.round(s.catalyst_score)}</span></div>
            </div>
          </td>
          <td>
            <div class="thesis-text">${esc(s.core_thesis)}</div>
            <div class="tags-row">${tagsHtml}</div>
          </td>
          <td class="col-num num">
            <div class="${pctCls(s.pct_20d)}" style="font-weight:700;">${fmtPct(s.pct_20d)}</div>
            <div class="text-muted" style="font-size:11px;">5日 ${fmtPct(s.pct_5d)}</div>
          </td>
          <td class="col-num num">
            <div style="font-weight:700;">${fmtNum(s.price, 2)}</div>
            <div class="${pctCls(s.pct)}" style="font-size:11.5px;font-weight:600;">${fmtPct(s.pct)}</div>
          </td>
          <td class="col-num num">
            <div>PE ${s.pe_ttm != null ? fmtNum(s.pe_ttm, 1) : '--'}</div>
            <div class="text-muted" style="font-size:11px;">${s.mv_yi != null ? `${s.mv_yi}亿` : '--'} · ${esc(s.val_label)}</div>
          </td>
          <td>
            <button class="btn-track ${isTracked ? 'is-tracked' : ''}" type="button" data-open-track="${esc(s.code)}">${isTracked ? '★ 已跟踪' : '+ 跟踪'}</button>
          </td>
        </tr>
      `);
      if (isExp) {
        html.push(renderDetailPanel(s));
      }
    });

    tbody.innerHTML = html.join('');
  }

  /* ========================================================================
     视图 2：基本面预期（业绩预告快报 / 个股研报 / 行业研报）
     ======================================================================== */
  function renderFundamentals() {
    const container = $('fundamentalsContent');
    if (!container || !state.data) return;
    const kw = state.fundSearch.trim().toLowerCase();

    if (state.fundSub === 'earnings') {
      let rows = state.data.earnings_feed || [];
      if (kw) {
        rows = rows.filter((e) => `${e.code} ${e.name} ${e.predict_type} ${e.content}`.toLowerCase().includes(kw));
      }
      if (state.fundQuick === 'positive') rows = rows.filter((e) => e.direction === 'positive');
      if (state.fundQuick === 'high_growth') rows = rows.filter((e) => e.amp_mid != null && e.amp_mid >= 50);

      if (!rows.length) {
        container.innerHTML = '<div class="empty-state">暂无匹配的业绩预告或快报记录</div>';
        return;
      }
      container.innerHTML = `
        <div class="table-card"><div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>公告日期</th>
                <th>标的</th>
                <th>来源 / 类型</th>
                <th class="col-num">净利同比中枢</th>
                <th class="col-num">增速区间</th>
                <th class="col-num">预计净利(万)</th>
                <th>业绩变动摘要</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map((e) => `
                <tr>
                  <td class="num text-muted">${esc(e.notice_date)}</td>
                  <td><strong>${esc(e.name)}</strong> <span class="num text-muted">${esc(e.code.slice(2))}</span></td>
                  <td>
                    <span class="tag ${e.direction === 'positive' ? 'tag-fund' : (e.direction === 'negative' ? 'tag-risk' : 'tag-val')}">${esc(e.predict_type)}</span>
                    <span class="text-muted" style="font-size:11px;margin-left:4px;">${esc(e.source_kind)}</span>
                  </td>
                  <td class="col-num num ${pctCls(e.amp_mid)}" style="font-weight:700;">${e.amp_mid != null ? `${e.amp_mid > 0 ? '+' : ''}${e.amp_mid.toFixed(1)}%` : '--'}</td>
                  <td class="col-num num text-muted">${e.amp_low != null && e.amp_high != null ? `${e.amp_low.toFixed(0)}% ~ ${e.amp_high.toFixed(0)}%` : '--'}</td>
                  <td class="col-num num">${e.amt_mid_wan != null ? e.amt_mid_wan.toLocaleString('zh-CN') : '--'}</td>
                  <td style="max-width:440px;font-size:12px;color:var(--text-secondary);">${esc(e.content || e.reason || '--')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div></div>
      `;
    } else if (state.fundSub === 'stock_reports') {
      let rows = state.data.stock_reports || [];
      if (kw) {
        rows = rows.filter((r) => `${r.code} ${r.name} ${r.org} ${r.industry} ${r.title}`.toLowerCase().includes(kw));
      }
      if (state.fundQuick === 'positive') {
        rows = rows.filter((r) => r.rating_change === '首次覆盖' || r.rating_change === '上调');
      }
      if (state.fundQuick === 'high_growth') {
        rows = rows.filter((r) => r.eps_growth != null && r.eps_growth >= 25);
      }
      if (!rows.length) {
        container.innerHTML = '<div class="empty-state">暂无匹配的个股研报记录</div>';
        return;
      }
      container.innerHTML = `
        <div class="table-card"><div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>发布日</th>
                <th>标的 / 行业</th>
                <th>机构与评级变动</th>
                <th>研报标题（点击直达原文）</th>
                <th class="col-num">当年→次年 EPS</th>
                <th class="col-num">次年预期增速</th>
                <th class="col-num">前瞻 PE</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map((r) => `
                <tr>
                  <td class="num text-muted">${esc(r.publish_date)}</td>
                  <td>
                    <strong>${esc(r.name)}</strong> <span class="num text-muted">${esc(r.code.slice(2))}</span>
                    <div style="font-size:11px;color:var(--text-faint);">${esc(r.industry || '--')}</div>
                  </td>
                  <td>
                    <span style="font-weight:600;">${esc(r.org)}</span>
                    <div style="margin-top:2px;">
                      ${r.rating ? `<span class="tag tag-fund">${esc(r.rating)}</span>` : ''}
                      ${r.rating_change === '首次覆盖' || r.rating_change === '上调' ? `<span class="tag tag-cat">${esc(r.rating_change)}</span>` : (r.rating_change ? `<span class="tag tag-val">${esc(r.rating_change)}</span>` : '')}
                    </div>
                  </td>
                  <td style="max-width:420px;">
                    <a href="${esc(r.url || '#')}" target="_blank" rel="noopener noreferrer" style="color:var(--text);font-weight:500;text-decoration:none;">${esc(r.title)} ↗</a>
                  </td>
                  <td class="col-num num">${r.eps_this != null || r.eps_next != null ? `${r.eps_this ?? '--'} → ${r.eps_next ?? '--'}` : '--'}</td>
                  <td class="col-num num ${pctCls(r.eps_growth)}" style="font-weight:700;">${r.eps_growth != null ? `${r.eps_growth > 0 ? '+' : ''}${r.eps_growth}%` : '--'}</td>
                  <td class="col-num num">${r.pe_next != null ? r.pe_next.toFixed(1) : (r.pe_this != null ? r.pe_this.toFixed(1) : '--')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div></div>
      `;
    } else {
      let rows = state.data.industry_reports || [];
      if (kw) {
        rows = rows.filter((r) => `${r.industry} ${r.org} ${r.title}`.toLowerCase().includes(kw));
      }
      container.innerHTML = rows.length
        ? `<div class="news-grid">${rows.map((r) => `
            <article class="news-card">
              <div class="news-head">
                <span><span class="tag tag-fund">${esc(r.industry || '行业')}</span> · ${esc(r.org)}</span>
                <span class="num">${esc(r.publish_date)}</span>
              </div>
              <div class="news-title">
                <a href="${esc(r.url || '#')}" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:none;">${esc(r.title)} ↗</a>
              </div>
              <div class="news-summary">${r.rating ? `评级：${esc(r.rating)}` : ''} ${r.rating_change ? `（${esc(r.rating_change)}）` : ''}</div>
            </article>
          `).join('')}</div>`
        : '<div class="empty-state">暂无匹配的行业研报</div>';
    }
  }

  /* ========================================================================
     视图 3：信息面催化（重大公告分级 / 机构调研 / 7x24电报 / 解禁减持排雷）
     ======================================================================== */
  function renderCatalysts() {
    const container = $('catalystsContent');
    if (!container || !state.data) return;
    const kw = state.catSearch.trim().toLowerCase();

    if (state.catSub === 'announcements') {
      let rows = state.data.announcements || [];
      if (kw) rows = rows.filter((a) => `${a.code} ${a.name} ${a.category} ${a.title}`.toLowerCase().includes(kw));
      if (state.catQuick === 'sa') rows = rows.filter((a) => a.grade === 'S' || a.grade === 'A');
      if (state.catQuick === 'risk') rows = rows.filter((a) => a.direction === 'negative');

      if (!rows.length) {
        container.innerHTML = '<div class="empty-state">暂无匹配的分级公告</div>';
        return;
      }
      container.innerHTML = `
        <div class="table-card"><div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>分级</th>
                <th>催化类别</th>
                <th>标的</th>
                <th>公告标题（点击直达原文）</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map((a) => `
                <tr>
                  <td class="num text-muted" style="white-space:nowrap;">${esc(a.display_time || a.notice_date)}</td>
                  <td><span class="grade-badge grade-${esc(a.grade)}">${esc(a.grade)}</span></td>
                  <td><span class="tag ${a.direction === 'positive' ? 'tag-cat' : 'tag-risk'}">${esc(a.category)}</span></td>
                  <td style="white-space:nowrap;"><strong>${esc(a.name)}</strong> <span class="num text-muted">${esc(a.code.slice(2))}</span></td>
                  <td><a href="${esc(a.url || '#')}" target="_blank" rel="noopener noreferrer" style="color:var(--text);text-decoration:none;font-weight:500;">${esc(a.title)} ↗</a></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div></div>
      `;
    } else if (state.catSub === 'surveys') {
      let rows = state.data.org_surveys || [];
      if (kw) rows = rows.filter((s) => `${s.code} ${s.name} ${(s.sample_orgs || []).join(' ')}`.toLowerCase().includes(kw));
      if (state.catQuick === 'sa') rows = rows.filter((s) => s.org_count >= 10);

      container.innerHTML = rows.length
        ? `<div class="table-card"><div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>最近调研日</th>
                  <th>标的</th>
                  <th class="col-num">机构总家数</th>
                  <th class="col-num">调研批次</th>
                  <th>调研方式</th>
                  <th>参与代表机构</th>
                </tr>
              </thead>
              <tbody>
                ${rows.map((s) => `
                  <tr>
                    <td class="num text-muted">${esc(s.latest_date)}</td>
                    <td><strong>${esc(s.name)}</strong> <span class="num text-muted">${esc(s.code.slice(2))}</span></td>
                    <td class="col-num num" style="font-weight:800;color:${s.org_count >= 20 ? 'var(--up)' : 'var(--accent)'};">${s.org_count} 家</td>
                    <td class="col-num num">${s.session_count} 次</td>
                    <td class="text-muted">${esc(s.way || '--')}</td>
                    <td style="max-width:440px;font-size:12px;color:var(--text-secondary);">${esc((s.sample_orgs || []).join('、'))}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div></div>`
        : '<div class="empty-state">暂无匹配的机构调研记录</div>';
    } else if (state.catSub === 'news') {
      let rows = state.data.fast_news || [];
      if (kw) rows = rows.filter((n) => `${n.title} ${n.summary} ${(n.themes || []).join(' ')}`.toLowerCase().includes(kw));
      if (state.catQuick === 'sa') rows = rows.filter((n) => n.is_red);

      const liveBar = `
        <div class="news-live-bar">
          <span>
            <strong>东财 7×24 实时电报</strong> ·
            ${state.liveNewsUpdatedAt
              ? `<span class="text-emerald">已前端直连更新于 ${esc(state.liveNewsUpdatedAt)}</span>（免配置直达分钟级快讯）`
              : '当前展示快照电报，点击右侧按钮可免登录直连拉取最新电报'}
          </span>
          <span class="num text-muted">最新一条：${esc((rows[0] && rows[0].time) || '--')}</span>
        </div>
      `;

      container.innerHTML = liveBar + (rows.length
        ? `<div class="news-grid">${rows.map((n) => `
            <article class="news-card ${n.is_red ? 'is-red' : ''}">
              <div class="news-head">
                <span class="num">${esc(n.time)}</span>
                <span>${(n.themes || []).map((t) => `<span class="tag tag-fund">${esc(t)}</span>`).join(' ')}</span>
              </div>
              <div class="news-title">${n.is_red ? '🔴 ' : ''}${esc(n.title)}</div>
              <div class="news-summary">${esc(n.summary)}</div>
            </article>
          `).join('')}</div>`
        : '<div class="empty-state">暂无匹配的 7×24 快讯</div>');
    } else {
      // 排雷：未来 30 日解禁 + 股东减持
      let unlocks = state.data.unlocks || [];
      let decs = (state.data.holder_changes || []).filter((h) => h.direction === '减持');
      if (kw) {
        unlocks = unlocks.filter((u) => `${u.code} ${u.name} ${u.share_type}`.toLowerCase().includes(kw));
        decs = decs.filter((h) => `${h.code} ${h.name} ${h.holder}`.toLowerCase().includes(kw));
      }
      container.innerHTML = `
        <div class="table-card" style="margin-bottom:14px;">
          <div class="table-meta-bar"><strong>未来 30 日大额限售股解禁排雷（共 ${unlocks.length} 条）</strong><span>重点规避解禁占比 ≥ 10% 或解禁市值 ≥ 10 亿元标的</span></div>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>解禁日期</th><th>倒计时</th><th>标的</th><th class="col-num">解禁市值(亿)</th><th class="col-num">占总股本/流通比</th><th>限售股份类型</th></tr></thead>
              <tbody>
                ${unlocks.slice(0, 60).map((u) => `
                  <tr>
                    <td class="num">${esc(u.free_date)}</td>
                    <td><span class="countdown-pill ${(u.days_left ?? 99) <= 7 ? 'is-soon' : ''}">${u.days_left != null ? `T-${u.days_left}天` : '--'}</span></td>
                    <td><strong>${esc(u.name)}</strong> <span class="num text-muted">${esc(u.code.slice(2))}</span></td>
                    <td class="col-num num ${(u.cap_yi || 0) >= 10 ? 'text-warn' : ''}" style="font-weight:700;">${u.cap_yi != null ? u.cap_yi.toFixed(2) : '--'}</td>
                    <td class="col-num num ${(u.ratio_pct || 0) >= 10 ? 'text-warn' : ''}" style="font-weight:700;">${u.ratio_pct != null ? `${u.ratio_pct.toFixed(2)}%` : '--'}</td>
                    <td class="text-muted" style="font-size:12px;">${esc(u.share_type || '--')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
        <div class="table-card">
          <div class="table-meta-bar"><strong>近期重要股东减持排雷（共 ${decs.length} 条）</strong><span>关注大比例持续减持压力</span></div>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>公告日</th><th>标的</th><th>变动股东</th><th class="col-num">减持股数(万股)</th><th class="col-num">变动比例</th></tr></thead>
              <tbody>
                ${decs.slice(0, 50).map((h) => `
                  <tr>
                    <td class="num text-muted">${esc(h.notice_date)}</td>
                    <td><strong>${esc(h.name || h.code)}</strong> <span class="num text-muted">${esc(h.code.slice(2))}</span></td>
                    <td style="max-width:340px;">${esc(h.holder)}</td>
                    <td class="col-num num text-warn" style="font-weight:700;">${h.change_wan != null ? h.change_wan.toFixed(2) : '--'}</td>
                    <td class="col-num num">${h.change_ratio != null ? `${h.change_ratio.toFixed(3)}%` : '--'}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }
  }

  /* ========================================================================
     视图 4：事件潜伏日历
     ======================================================================== */
  function renderCalendar() {
    const wrap = $('calendarTimeline');
    if (!wrap || !state.data) return;

    const allEvents = [];
    (state.data.calendar_events || []).forEach((ev) => allEvents.push({ ...ev, kind: ev.type === '宏观数据' ? 'macro' : 'industry' }));

    // 加入高冲击力解禁事件（市值 >= 15亿 或 占比 >= 20%）作为风险日历提醒
    (state.data.unlocks || []).forEach((u) => {
      if ((u.cap_yi || 0) >= 15 || (u.ratio_pct || 0) >= 20) {
        allEvents.push({
          id: `ul_${u.code}_${u.free_date}`,
          date: u.free_date,
          week: '',
          days_left: u.days_left,
          title: `⚠️ 大额解禁：${u.name}(${u.code.slice(2)}) 解禁约 ${u.cap_yi ?? '--'} 亿元（占比 ${u.ratio_pct ?? '--'}%）`,
          type: '大额解禁节点',
          star: 4,
          mark_red: (u.cap_yi || 0) >= 30,
          themes: ['解禁排雷'],
          kind: 'unlock',
        });
      }
    });

    // 加入用户自定义事件
    state.customEvents.forEach((ce) => {
      allEvents.push({
        id: ce.id,
        date: ce.date,
        week: '',
        days_left: daysUntil(ce.date),
        title: ce.title + (ce.stocks ? `（关联：${ce.stocks}）` : ''),
        type: '我的自定义事件',
        star: Number(ce.star || 4),
        mark_red: Number(ce.star || 4) >= 5,
        themes: [ce.theme || '自定义潜伏'],
        kind: 'custom',
        isCustom: true,
      });
    });

    let filtered = allEvents;
    if (state.calFilter === 'red') filtered = filtered.filter((e) => e.mark_red);
    else if (state.calFilter !== 'all') filtered = filtered.filter((e) => e.kind === state.calFilter);

    filtered.sort((a, b) => (a.date || '').localeCompare(b.date || '') || (b.star || 0) - (a.star || 0));

    if (!filtered.length) {
      wrap.innerHTML = '<div class="empty-state">当前筛选下暂无日历事件，可点击右上角「+ 添加自定义潜伏事件」。</div>';
      return;
    }

    const byDay = new Map();
    filtered.forEach((ev) => {
      const k = ev.date || '待定';
      if (!byDay.has(k)) byDay.set(k, []);
      byDay.get(k).push(ev);
    });

    const html = [];
    byDay.forEach((list, dateStr) => {
      const dLeft = daysUntil(dateStr);
      const cdText = dLeft == null ? '待定' : (dLeft < 0 ? `已过 ${-dLeft} 天` : (dLeft === 0 ? '今日兑现' : `T-${dLeft} 天`));
      const weekStr = list.find((x) => x.week)?.week || '';
      html.push(`
        <section class="day-group">
          <div class="day-head">
            <div class="day-head-left">
              <span class="day-date num">${esc(dateStr)}</span>
              <span class="day-week">${esc(weekStr)}</span>
              <span class="countdown-pill ${dLeft != null && dLeft >= 0 && dLeft <= 3 ? 'is-soon' : ''}">${esc(cdText)}</span>
            </div>
            <span class="text-muted" style="font-size:12px;">${list.length} 项事件</span>
          </div>
          <div class="event-list">
            ${list.map((ev) => `
              <div class="event-item ${ev.mark_red ? 'is-red' : ''}">
                <div class="event-main">
                  <div class="event-title">${esc(ev.title)}</div>
                  <div class="event-meta">
                    <span class="star-str">${'★'.repeat(ev.star || 3)}</span>
                    <span class="tag ${ev.kind === 'unlock' ? 'tag-risk' : (ev.isCustom ? 'tag-cat' : 'tag-fund')}">${esc(ev.type)}</span>
                    ${(ev.themes || []).map((t) => `<span class="tag tag-val">${esc(t)}</span>`).join('')}
                  </div>
                </div>
                ${ev.isCustom ? `<button class="btn-mini" type="button" data-del-event="${esc(ev.id)}">删除</button>` : ''}
              </div>
            `).join('')}
          </div>
        </section>
      `);
    });
    wrap.innerHTML = html.join('');
  }

  /* ========================================================================
     视图 5：行业预期热力
     ======================================================================== */
  function renderIndustries() {
    const grid = $('industriesGrid');
    if (!grid || !state.data) return;

    const list = [...(state.data.industries || [])];
    if (state.indSort === 'gold_count') list.sort((a, b) => b.gold_count - a.gold_count || b.heat_score - a.heat_score);
    else if (state.indSort === 'survey_orgs') list.sort((a, b) => b.survey_orgs - a.survey_orgs || b.heat_score - a.heat_score);
    else if (state.indSort === 'low_20d') list.sort((a, b) => (a.avg_pct_20d ?? 999) - (b.avg_pct_20d ?? 999));
    else list.sort((a, b) => b.heat_score - a.heat_score);

    if (!list.length) {
      grid.innerHTML = '<div class="empty-state">暂无行业预期聚合数据</div>';
      return;
    }

    grid.innerHTML = list.map((ind) => `
      <article class="ind-card" data-jump-industry="${esc(ind.industry)}">
        <div class="ind-top">
          <div>
            <div class="ind-name">${esc(ind.industry)}</div>
            <div style="font-size:11.5px;color:var(--text-muted);margin-top:2px;">
              覆盖 ${ind.stock_count} 只 · 黄金预期差 <b class="text-emerald">${ind.gold_count}</b> 只 · 20日均涨 <b class="num ${pctCls(ind.avg_pct_20d)}">${fmtPct(ind.avg_pct_20d)}</b>
            </div>
          </div>
          <div style="text-align:right;">
            <div class="ind-heat num">${ind.heat_score.toFixed(1)}</div>
            <div style="font-size:10.5px;color:var(--text-faint);">行业热度</div>
          </div>
        </div>
        <div class="ind-metrics num">
          <div><span>业绩预喜</span><b>${ind.positive_earnings}</b></div>
          <div><span>近期研报</span><b>${ind.report_count}</b></div>
          <div><span>调研机构</span><b>${ind.survey_orgs}</b></div>
          <div><span>利好公告</span><b>${ind.pos_ann_count}</b></div>
        </div>
        <div class="ind-leaders">
          <span class="text-faint">核心标的：</span>
          ${(ind.leaders || []).map((l) => `<span class="leader-pill">${esc(l.name)} <b class="num">${Math.round(l.score)}</b></span>`).join('')}
        </div>
      </article>
    `).join('');
  }

  /* ========================================================================
     视图 6：我的预期跟踪本 + 数据源健康度
     ======================================================================== */
  function renderJournal() {
    const listEl = $('journalList');
    if (listEl) {
      if ($('badgeJournal')) $('badgeJournal').textContent = state.journal.length;
      if (!state.journal.length) {
        listEl.innerHTML = `
          <div class="empty-state" style="grid-column:1/-1;">
            暂无预期跟踪记录。<br />
            可在「预期差雷达」中点击任意标的右侧 <strong>+ 跟踪</strong>，或点击上方 <strong>+ 手动建档</strong> 开始沉淀你的预期假设与证伪条件。
          </div>
        `;
      } else {
        const stockMap = new Map((state.data?.stocks || []).map((s) => [s.code, getStockQuote(s)]));
        listEl.innerHTML = state.journal.map((j) => {
          const normCode = normalizeInputCode(j.code);
          const live = state.liveQuotes.get(normCode) || stockMap.get(normCode);
          const curPrice = live ? live.price : null;
          const entry = Number(j.entryPrice);
          const pnl = (curPrice != null && Number.isFinite(entry) && entry > 0)
            ? ((curPrice - entry) / entry) * 100
            : null;
          const dLeft = daysUntil(j.catalystDate);
          const stMeta = STATUS_META[j.status] || STATUS_META.watching;
          return `
            <article class="journal-card">
              <div class="jc-head">
                <div>
                  <div class="jc-title">${esc(j.name)} <span class="num text-muted" style="font-size:12px;">${esc(normCode)}</span></div>
                  <div style="font-size:11px;color:var(--text-faint);">建档于 ${esc(j.createdAt || '--')}</div>
                </div>
                <span class="jc-status ${stMeta.cls}">${stMeta.label}</span>
              </div>
              <div class="jc-metrics num">
                <div><span>建档 / 现价</span><b>${Number.isFinite(entry) && entry > 0 ? entry.toFixed(2) : '--'} / ${fmtNum(curPrice, 2)}</b></div>
                <div><span>建档至今收益</span><b class="${pctCls(pnl)}">${fmtPct(pnl)}</b></div>
                <div><span>催化节点</span><b>${j.catalystDate ? `${j.catalystDate.slice(5)} (${dLeft != null ? (dLeft >= 0 ? `T-${dLeft}` : `已过${-dLeft}天`) : ''})` : '未设定'}</b></div>
              </div>
              <div class="jc-thesis"><strong>预期逻辑：</strong>${esc(j.thesis)}</div>
              ${j.invalidation ? `<div class="jc-invalid"><strong>证伪/止损：</strong>${esc(j.invalidation)}</div>` : ''}
              <div class="jc-foot">
                <a class="ext-link" href="https://quote.eastmoney.com/${esc(normCode.toLowerCase())}.html" target="_blank" rel="noopener noreferrer">东财行情 ↗</a>
                <div style="display:flex;gap:6px;">
                  <button class="btn-mini" type="button" data-edit-journal="${esc(j.id)}">编辑</button>
                  <button class="btn-mini" type="button" data-del-journal="${esc(j.id)}">删除</button>
                </div>
              </div>
            </article>
          `;
        }).join('');
      }
    }

    // 渲染 10 大数据源采集状态
    const srcEl = $('sourceStatusList');
    if (srcEl && state.data && state.data.meta) {
      const list = state.data.meta.source_status || [];
      srcEl.innerHTML = list.map((s) => `
        <div class="src-row">
          <span>${esc(s.name)}</span>
          <span class="num ${s.ok ? 'src-ok' : 'src-err'}">${s.ok ? `✓ ${s.count} 条` : `⚠ 缓存(${s.count})`}</span>
        </div>
      `).join('');
    }
  }

  /* ========================================================================
     模态框交互（跟踪本建档 & 自定义事件）
     ======================================================================== */
  function openTrackModal(code = '', existingId = null) {
    state.editingJournalId = existingId;
    const modal = $('trackModal');
    if (!modal) return;

    const existing = existingId
      ? state.journal.find((x) => x.id === existingId)
      : (code ? state.journal.find((x) => normalizeInputCode(x.code) === normalizeInputCode(code)) : null);

    if (existing) {
      state.editingJournalId = existing.id;
      $('trackModalTitle').textContent = `编辑预期跟踪 · ${existing.name}`;
      $('tfCode').value = existing.code;
      $('tfName').value = existing.name;
      $('tfEntryPrice').value = existing.entryPrice || '';
      $('tfCatalystDate').value = existing.catalystDate || '';
      $('tfStatus').value = existing.status || 'watching';
      $('tfThesis').value = existing.thesis || '';
      $('tfInvalidation').value = existing.invalidation || '';
    } else {
      const stock = code ? (state.data?.stocks || []).map(getStockQuote).find((s) => s.code === code) : null;
      $('trackModalTitle').textContent = stock ? `加入预期跟踪 · ${stock.name}` : '新建预期跟踪记录';
      $('tfCode').value = stock ? stock.code : '';
      $('tfName').value = stock ? stock.name : '';
      $('tfEntryPrice').value = stock && stock.price != null ? stock.price : '';
      $('tfCatalystDate').value = '';
      $('tfStatus').value = 'watching';
      $('tfThesis').value = stock ? `${stock.core_thesis}（综合预期分 ${stock.expectation_score}，20日涨跌 ${fmtPct(stock.pct_20d)}）` : '';
      $('tfInvalidation').value = stock && stock.has_risk ? `注意已有风险项：${(stock.risk_tags || []).join('、')}` : '';
    }
    modal.hidden = false;
  }

  function closeModal(id) {
    const el = $(id);
    if (el) el.hidden = true;
  }

  /* ========================================================================
     CSV 导出 & Tab 切换
     ======================================================================== */
  function exportRadarCsv() {
    const rows = getFilteredRadarStocks();
    if (!rows.length) {
      showToast('当前列表为空，无可导出数据');
      return;
    }
    const headers = ['排名', '代码', '名称', '行业', '象限定位', '综合预期分', '基本面分', '信息面分', '双引擎', '核心预期逻辑', '20日涨跌%', '今日涨跌%', '最新价', 'PE-TTM', '总市值(亿)', '估值标签', '排雷提示'];
    const csvRows = [headers.join(',')];
    rows.forEach((s, i) => {
      const cols = [
        i + 1,
        s.code,
        s.name,
        s.industry,
        s.quadrant_label,
        s.expectation_score,
        s.fundamental_score,
        s.catalyst_score,
        s.dual_engine ? '是' : '否',
        s.core_thesis,
        s.pct_20d ?? '',
        s.pct ?? '',
        s.price ?? '',
        s.pe_ttm ?? '',
        s.mv_yi ?? '',
        s.val_label,
        (s.risk_tags || []).join(' / '),
      ].map((v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`);
      csvRows.push(cols.join(','));
    });

    const blob = new Blob(['\uFEFF' + csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `A股预期差研判_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast(`已导出 ${rows.length} 条标的 CSV`);
  }

  function switchTab(tabId) {
    state.activeTab = tabId;
    document.querySelectorAll('#mainTabs .tab-btn').forEach((btn) => {
      const act = btn.dataset.tab === tabId;
      btn.classList.toggle('is-active', act);
      btn.setAttribute('aria-selected', act ? 'true' : 'false');
    });
    document.querySelectorAll('.view-panel').forEach((panel) => {
      panel.hidden = panel.id !== `panel-${tabId}`;
    });
    renderActiveTab();
  }

  function renderActiveTab() {
    if (!state.data) return;
    if (state.activeTab === 'radar') {
      renderScatterChart();
      renderRadarTable();
    } else if (state.activeTab === 'fundamentals') {
      renderFundamentals();
    } else if (state.activeTab === 'catalysts') {
      renderCatalysts();
    } else if (state.activeTab === 'calendar') {
      renderCalendar();
    } else if (state.activeTab === 'industries') {
      renderIndustries();
    } else if (state.activeTab === 'journal') {
      renderJournal();
    }
  }

  function renderAll() {
    renderScatterChart();
    renderRadarTable();
    renderActiveTab();
  }

  /* ========================================================================
     自动倒计时轮询
     ======================================================================== */
  function startAutoTimer() {
    clearInterval(state.timerId);
    state.timerId = setInterval(() => {
      if (!state.autoRefresh || document.hidden) return;
      state.countdown--;
      if (state.countdown <= 0) {
        state.countdown = 300;
        loadSnapshot(false);
      }
      const mm = String(Math.floor(state.countdown / 60)).padStart(2, '0');
      const ss = String(state.countdown % 60).padStart(2, '0');
      if ($('autoBtnLabel')) $('autoBtnLabel').textContent = `自动同步 · ${mm}:${ss}`;
    }, 1000);
  }

  /* ========================================================================
     事件绑定
     ======================================================================== */
  function bindEvents() {
    $('themeBtn')?.addEventListener('click', toggleTheme);
    $('refreshBtn')?.addEventListener('click', () => loadSnapshot(true));
    $('liveQuoteBtn')?.addEventListener('click', () => refreshLiveQuotes(true));
    $('autoBtn')?.addEventListener('click', () => {
      state.autoRefresh = !state.autoRefresh;
      $('autoBtn').classList.toggle('is-active', state.autoRefresh);
      if ($('autoBtnLabel')) $('autoBtnLabel').textContent = state.autoRefresh ? '自动同步 · 05:00' : '自动同步已暂停';
      showToast(state.autoRefresh ? '已开启 5 分钟自动同步' : '已暂停自动同步');
    });

    // 主 Tab 切换
    $('mainTabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn');
      if (btn) switchTab(btn.dataset.tab);
    });

    // 顶部 KPI 卡片快捷联动
    $('kpiGrid')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-kpi-action]');
      if (!card) return;
      const act = card.dataset.kpiAction;
      if (act === 'tab_fundamentals') { switchTab('fundamentals'); return; }
      if (act === 'tab_catalysts') { switchTab('catalysts'); return; }
      if (act === 'tab_calendar') { switchTab('calendar'); return; }
      switchTab('radar');
      state.radarFilter = act;
      document.querySelectorAll('#radarFilters .pill-btn').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.filter === act);
      });
      renderScatterChart();
      renderRadarTable();
    });

    // 折叠四象限图
    const collapsed = localStorage.getItem(STORAGE_KEYS.CHART_COLLAPSED) === '1';
    if (collapsed && $('quadrantBody')) {
      $('quadrantBody').hidden = true;
      if ($('toggleChartBtn')) $('toggleChartBtn').textContent = '展开图表';
    }
    $('toggleChartBtn')?.addEventListener('click', () => {
      const body = $('quadrantBody');
      if (!body) return;
      body.hidden = !body.hidden;
      $('toggleChartBtn').textContent = body.hidden ? '展开图表' : '收起图表';
      localStorage.setItem(STORAGE_KEYS.CHART_COLLAPSED, body.hidden ? '1' : '0');
    });

    // 雷达搜索与筛选
    const searchInput = $('radarSearch');
    searchInput?.addEventListener('input', () => {
      state.radarSearch = searchInput.value;
      if ($('clearSearchBtn')) $('clearSearchBtn').hidden = !searchInput.value;
      renderScatterChart();
      renderRadarTable();
    });
    $('clearSearchBtn')?.addEventListener('click', () => {
      searchInput.value = '';
      state.radarSearch = '';
      $('clearSearchBtn').hidden = true;
      renderScatterChart();
      renderRadarTable();
    });
    $('radarFilters')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      state.radarFilter = btn.dataset.filter;
      $('radarFilters').querySelectorAll('.pill-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderScatterChart();
      renderRadarTable();
    });
    $('clearIndustryBtn')?.addEventListener('click', () => {
      state.selectedIndustry = '';
      if ($('industryChip')) $('industryChip').hidden = true;
      renderScatterChart();
      renderRadarTable();
    });
    $('exportCsvBtn')?.addEventListener('click', exportRadarCsv);

    // 表格排序与行展开/跟踪按钮
    $('radarTable')?.querySelector('thead')?.addEventListener('click', (e) => {
      const th = e.target.closest('th.sortable');
      if (!th) return;
      const key = th.dataset.sort;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
      } else {
        state.sortKey = key;
        state.sortDir = key === 'rank' ? 'asc' : 'desc';
      }
      $('radarTable').querySelectorAll('th.sortable').forEach((el) => {
        el.classList.remove('is-sorted-asc', 'is-sorted-desc');
        if (el === th) el.classList.add(state.sortDir === 'asc' ? 'is-sorted-asc' : 'is-sorted-desc');
      });
      renderRadarTable();
    });

    $('radarTbody')?.addEventListener('click', (e) => {
      const trackBtn = e.target.closest('[data-open-track]');
      if (trackBtn) {
        e.stopPropagation();
        openTrackModal(trackBtn.dataset.openTrack);
        return;
      }
      if (e.target.closest('a')) return;
      const row = e.target.closest('tr.stock-row');
      if (!row) return;
      const code = row.dataset.code;
      state.expandedCode = state.expandedCode === code ? '' : code;
      renderRadarTable();
    });

    // 基本面子视图
    $('fundSubtabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.subtab-btn');
      if (btn) {
        state.fundSub = btn.dataset.sub;
        $('fundSubtabs').querySelectorAll('.subtab-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderFundamentals();
      }
      const pill = e.target.closest('[data-ff]');
      if (pill) {
        state.fundQuick = pill.dataset.ff;
        $('fundQuickPills').querySelectorAll('.pill-btn').forEach((b) => b.classList.toggle('is-active', b === pill));
        renderFundamentals();
      }
    });
    $('fundSearch')?.addEventListener('input', (e) => {
      state.fundSearch = e.target.value;
      renderFundamentals();
    });

    // 信息面子视图
    $('catSubtabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.subtab-btn');
      if (btn) {
        state.catSub = btn.dataset.sub;
        $('catSubtabs').querySelectorAll('.subtab-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderCatalysts();
        if (state.catSub === 'news') refreshLiveFastNews(false);
      }
      const pill = e.target.closest('[data-cf]');
      if (pill) {
        state.catQuick = pill.dataset.cf;
        $('catQuickPills').querySelectorAll('.pill-btn').forEach((b) => b.classList.toggle('is-active', b === pill));
        renderCatalysts();
      }
    });
    $('liveNewsBtn')?.addEventListener('click', () => {
      state.catSub = 'news';
      $('catSubtabs')?.querySelectorAll('.subtab-btn').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.sub === 'news');
      });
      renderCatalysts();
      refreshLiveFastNews(true);
    });
    $('catSearch')?.addEventListener('input', (e) => {
      state.catSearch = e.target.value;
      renderCatalysts();
    });

    // 日历筛选与添加/删除自定义事件
    $('calFilters')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      state.calFilter = btn.dataset.cal;
      $('calFilters').querySelectorAll('.pill-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderCalendar();
    });
    $('addEventBtn')?.addEventListener('click', () => {
      $('efDate').value = new Date().toISOString().slice(0, 10);
      $('eventModal').hidden = false;
    });
    $('eventForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      state.customEvents.push({
        id: `ce_${Date.now()}`,
        date: $('efDate').value,
        theme: $('efTheme').value.trim(),
        title: $('efTitle').value.trim(),
        stocks: $('efStocks').value.trim(),
        star: Number($('efStar').value || 4),
      });
      saveJson(STORAGE_KEYS.CUSTOM_EVENTS, state.customEvents);
      $('eventForm').reset();
      closeModal('eventModal');
      if ($('badgeCalendar')) $('badgeCalendar').textContent = (state.data?.calendar_events?.length || 0) + state.customEvents.length;
      renderCalendar();
      showToast('已添加到潜伏日历');
    });
    $('calendarTimeline')?.addEventListener('click', (e) => {
      const del = e.target.closest('[data-del-event]');
      if (!del) return;
      state.customEvents = state.customEvents.filter((x) => x.id !== del.dataset.delEvent);
      saveJson(STORAGE_KEYS.CUSTOM_EVENTS, state.customEvents);
      renderCalendar();
      showToast('已删除自定义事件');
    });

    // 行业排序与联动跳转
    $('indSortBtns')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ind-sort]');
      if (!btn) return;
      state.indSort = btn.dataset.indSort;
      $('indSortBtns').querySelectorAll('.pill-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderIndustries();
    });
    $('industriesGrid')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-jump-industry]');
      if (!card) return;
      const ind = card.dataset.jumpIndustry;
      state.selectedIndustry = ind;
      state.radarFilter = 'all';
      $('radarFilters').querySelectorAll('.pill-btn').forEach((b) => b.classList.toggle('is-active', b.dataset.filter === 'all'));
      if ($('industryChip')) {
        $('industryChipText').textContent = `行业：${ind}`;
        $('industryChip').hidden = false;
      }
      switchTab('radar');
      showToast(`已筛选「${ind}」行业预期标的`);
    });

    // 跟踪本建档、编辑、删除与导入导出
    $('newTrackBtn')?.addEventListener('click', () => openTrackModal('', null));
    $('trackForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const record = {
        id: state.editingJournalId || `jn_${Date.now()}`,
        code: normalizeInputCode($('tfCode').value),
        name: $('tfName').value.trim(),
        entryPrice: $('tfEntryPrice').value ? Number($('tfEntryPrice').value) : null,
        catalystDate: $('tfCatalystDate').value,
        status: $('tfStatus').value,
        thesis: $('tfThesis').value.trim(),
        invalidation: $('tfInvalidation').value.trim(),
        createdAt: new Date().toISOString().slice(0, 10),
      };
      const idx = state.journal.findIndex((x) => x.id === record.id);
      if (idx >= 0) {
        record.createdAt = state.journal[idx].createdAt;
        state.journal[idx] = record;
      } else {
        state.journal.unshift(record);
      }
      saveJson(STORAGE_KEYS.JOURNAL, state.journal);
      closeModal('trackModal');
      if ($('badgeJournal')) $('badgeJournal').textContent = state.journal.length;
      renderRadarTable();
      renderJournal();
      refreshLiveQuotes(false);
      showToast(`已保存「${record.name}」预期跟踪记录`);
    });

    $('journalList')?.addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-journal]');
      if (editBtn) { openTrackModal('', editBtn.dataset.editJournal); return; }
      const delBtn = e.target.closest('[data-del-journal]');
      if (delBtn) {
        state.journal = state.journal.filter((x) => x.id !== delBtn.dataset.delJournal);
        saveJson(STORAGE_KEYS.JOURNAL, state.journal);
        renderRadarTable();
        renderJournal();
        showToast('已移除跟踪记录');
      }
    });

    $('exportJournalBtn')?.addEventListener('click', () => {
      const bundle = { journal: state.journal, customEvents: state.customEvents, exportedAt: new Date().toISOString() };
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `预期跟踪本备份_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      showToast('已导出跟踪本与自定义事件备份');
    });

    $('importJournalInput')?.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (Array.isArray(parsed.journal)) {
          state.journal = parsed.journal;
          saveJson(STORAGE_KEYS.JOURNAL, state.journal);
        }
        if (Array.isArray(parsed.customEvents)) {
          state.customEvents = parsed.customEvents;
          saveJson(STORAGE_KEYS.CUSTOM_EVENTS, state.customEvents);
        }
        renderAll();
        showToast('备份导入成功');
      } catch (err) {
        showToast('备份文件格式错误');
      }
      e.target.value = '';
    });

    // 弹窗关闭
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.addEventListener('click', (e) => {
        if (e.target === bg) bg.hidden = true;
      });
    });

    // 快捷键：/ 聚焦搜索，Esc 关闭弹窗
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeModal('trackModal');
        closeModal('eventModal');
        return;
      }
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === '/' && state.activeTab === 'radar' && searchInput) {
        e.preventDefault();
        searchInput.focus();
      }
    });
  }

  function init() {
    bindEvents();
    loadSnapshot(false);
    startAutoTimer();
  }

  init();
})();
