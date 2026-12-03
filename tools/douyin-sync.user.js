// ==UserScript==
// @name         抖音收藏同步 · marginalia
// @namespace    https://marginalia.201573.xyz
// @version      1.5
// @description  在抖音收藏页注入可拖动的「抖音收藏同步」浮动按钮（增量：只抓新增）+「抖音完整同步」按钮（完整扫描：扫完整收藏列表，补齐历史未收录）。自动跳过已收录、自动拉文字稿；用 GM_xmlhttpRequest 绕过抖音页面 CSP 拦截，结束弹出明确总结。
// @match        https://www.douyin.com/*
// @match        https://douyin.com/*
// @connect      *
// @grant        GM_xmlhttpRequest
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // 经 VPS 反代后境内可达的地址（workers.dev 在大陆常被墙，故走 201573.xyz 反代）
  // 如需更换入库 Worker，改这一行即可（与书签生成器预填地址保持一致）
  const WORKER = 'https://transcribe.201573.xyz/douyin-ingest';

  // GM_xmlhttpRequest 在扩展特权上下文发请求，绕过抖音页面的 CSP（connect-src）拦截。
  // 包装成 Promise，接口与 fetch 类似。
  function gmFetch(url, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      if (typeof GM_xmlhttpRequest === 'undefined') {
        // 兜底：某些管理器不支持 GM_xmlhttpRequest 时退回原生 fetch（仍可能受 CSP 影响）
        var f = opts.method || 'GET';
        var init = { method: f, headers: opts.headers || {} };
        if (opts.body) init.body = opts.body;
        fetch(url, init).then(function (r) {
          r.text().then(function (txt) {
            var data; try { data = JSON.parse(txt); } catch (e) { data = txt; }
            resolve({ status: r.status, data: data });
          });
        }).catch(function (e) { reject(e); });
        return;
      }
      GM_xmlhttpRequest({
        method: opts.method || 'GET',
        url: url,
        headers: opts.headers || {},
        data: opts.body,
        timeout: 60000,
        onload: function (r) {
          var data; try { data = JSON.parse(r.responseText); } catch (e) { data = r.responseText; }
          resolve({ status: r.status, data: data });
        },
        onerror: function (e) { reject(new Error((e && e.error) || 'network error (GM_xmlhttpRequest)')); },
        ontimeout: function () { reject(new Error('请求超时')); },
      });
    });
  }

  function runSync(btn, mode) {
    mode = mode || 'incremental';
    if (btn.dataset.busy === '1') return; // 防重复点击
    btn.dataset.busy = '1';
    btn.textContent = '同步中 ⏳';
    btn.style.opacity = '0.75';
    btn.style.cursor = 'default';

    var W = WORKER;
    if (!W) { alert('Worker 地址未配置'); restoreBtn(); return; }

    function qa(s) { return [].slice.call(document.querySelectorAll(s)); }

    // —— 顶部状态条（立即出现，实时更新）——
    var bar = document.createElement('div');
    bar.id = 'dySyncBar';
    bar.style.cssText = 'position:fixed;left:0;right:0;z-index:2147483647;background:#7a2e2e;color:#fff;padding:10px 18px;font:14px/1.4 sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3);width:100%;text-align:center';
    document.body.appendChild(bar);
    function setStatus(t) { bar.textContent = t; }

    // 先把状态条 dock 到抖音头部正下方（避免压住浏览器 UI / 被头部遮挡）
    setStatus('正在准备同步，马上开始扫描…');
    try {
      var _b = 0;
      qa('header,nav,[class*=header],[class*=Header],[class*=nav],[class*=Nav],[class*=top],[class*=Top]').forEach(function (el) {
        var r = el.getBoundingClientRect(); if (r.top <= 2 && r.height > 15 && r.bottom > _b) _b = r.bottom;
      });
      bar.style.top = (_b > 0 ? _b + 6 : 64) + 'px';
    } catch (e) { bar.style.top = '64px'; }

    function restoreBtn() {
      btn.dataset.busy = '0';
      btn.textContent = '抖音收藏同步';
      btn.style.opacity = '1';
      btn.style.cursor = 'pointer';
    }
    function closeBar(delay) {
      setTimeout(function () { if (bar.parentNode) bar.parentNode.removeChild(bar); }, delay || 6000);
    }

    var store = {}, order = [], known = null, knownResolved = false, knownStreak = 0, totalSeen = 0, finishDeferred = false;

    function realCover(a) {
      var img = a.querySelector('img'); if (!img) return '';
      var c = [];
      ['data-src', 'data-lazy-src', 'data-actualsrc', 'data-original'].forEach(function (x) { var v = img.getAttribute(x); if (v) c.push(v); });
      if (img.getAttribute('srcset')) { var s = img.getAttribute('srcset').trim().split(/\s+/); c.push(s[0].split(' ')[0]); }
      if (img.currentSrc) c.push(img.currentSrc);
      c.push(img.src);
      var el = a; while (el) { var bi = ''; try { bi = getComputedStyle(el).backgroundImage; } catch (e) {}
        var mm = bi && bi.match(/url\(['"]?(https?:[^\s'"]+)/); if (mm) c.push(mm[1]); el = el.parentElement; }
      for (var i = 0; i < c.length; i++) { var u = (c[i] || '').trim(); if (!u) continue; if (u.indexOf('data:') === 0) continue; if (/placeholder|gray|1x1|blank/i.test(u)) continue; return u.charAt(0) === '/' && u.charAt(1) === '/' ? 'https:' + u : u; }
      return '';
    }

    function collect() {
      qa('a[href*="/video/"]').forEach(function (a) {
        var m = a.href.match(/video\/(\d+)/); if (!m) return;
        var id = m[1]; if (store[id]) return;
        order.push(id); totalSeen++;
        if (known && known.has(id)) { knownStreak++; } else { knownStreak = 0; }
        var img = a.querySelector('img');
        store[id] = { id: id, title: (img && img.alt) || a.getAttribute('title') || a.textContent.trim().slice(0, 80) || '', url: a.href, cover: realCover(a) };
      });
    }

    function cacheKnown(ids) { try { localStorage.setItem('dyKnown', JSON.stringify(ids)); } catch (e) {} }
    function loadCachedKnown() { try { var s = localStorage.getItem('dyKnown'); return s ? JSON.parse(s) : null; } catch (e) { return null; } }
    function fetchKnown() {
      return gmFetch(W + '/known', { method: 'GET' }).then(function (r) {
        var d = r.data;
        if (d && Array.isArray(d.ids) && d.ids.length) { cacheKnown(d.ids); return new Set(d.ids); }
        throw 0;
      }).catch(function () { var c = loadCachedKnown(); return c ? new Set(c) : null; });
    }

    function scrollAll() {
      var k = 0;
      function nudge() {
        if (k++ > 12) return;
        window.scrollBy(0, 1200);
        window.scrollTo(0, document.body.scrollHeight);
        try { document.documentElement.scrollTop = document.documentElement.scrollHeight; } catch (e) {}
        qa('*').forEach(function (el) { var oy = getComputedStyle(el).overflowY; if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 10) { try { el.scrollTop = el.scrollHeight; } catch (e) {} } });
        try { window.dispatchEvent(new Event('scroll', { bubbles: true })); document.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (e) {}
        setTimeout(nudge, 120);
      }
      nudge();
      qa('button,a').forEach(function (b) {
        var t = (b.textContent || '').replace(/\s/g, '');
        if (t.indexOf('加载更多') >= 0 || t.indexOf('查看全部') >= 0 || t.indexOf('点击加载') >= 0) { try { b.click(); } catch (e) {} }
      });
    }

    var isFull = (mode === 'full');
    var tries = 0, stable = 0, MAX = isFull ? 300 : 120, last = 0;
    function step() {
      collect(); var total = Object.keys(store).length;
      var modeHint = isFull ? ' 完整扫描模式：扫完整收藏列表（不会在已知边界停）…' : (known ? (' 条，自动跳过已收录内容，滚动到新内容…') : ' 条（正在确认已收录，先扫描）');
      setStatus('已扫描 ' + total + modeHint + '（第 ' + (tries + 1) + ' 轮）');
      scrollAll();
      setTimeout(function () {
        collect(); var now = Object.keys(store).length;
        tries++;
        if (now > last) { stable = 0; } else { stable++; }
        last = now;
        // 增量模式：连续命中 10 个已收录即判定到边界、停；完整模式忽略此条件，扫到底
        if ((!isFull && knownStreak >= 10) || stable >= 3 || tries >= MAX) { finish(); } else { step(); }
      }, 900);
    }

    function finish() {
      // known 还没回来就先等一下，避免把已收录的全量重发
      if (!knownResolved && !finishDeferred) {
        finishDeferred = true;
        setStatus('正在确认已收录内容…');
        setTimeout(finish, 700);
        return;
      }
      var entries = order.map(function (k) { return store[k]; }).filter(Boolean);
      var skippedKnown = 0;
      if (known) { var before = entries.length; entries = entries.filter(function (e) { return !known.has(e.id); }); skippedKnown = before - entries.length; }
      entries.forEach(function (e, i) { e.idx = i; });

      // 完整同步：把抖音真实收藏顺序（order 按 DOM 从上到下）整体重写 fav_order。
      // 关键：即使没有新增视频也要执行——否则收藏都已在册时点「完整同步」只提示没新内容，
      // 顺序永远不更新（这正是之前点了没变化的原因）。
      function doReorder() {
        if (!(isFull && order.length)) return Promise.resolve(null);
        setStatus('正在按抖音真实收藏顺序重排…');
        return gmFetch(W + '/reorder?t=mg-reorder-7f3a', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: order }),
        }).then(function (rr) {
          var dd = rr.data || {};
          if (dd.status === 'ok') {
            setStatus('✅ 顺序已按抖音收藏重排（共 ' + (dd.total || '') + ' 条），刷新视频页即生效');
          } else {
            setStatus('顺序重排返回：' + (dd.status || '未知') + '（可稍后重试完整同步）');
          }
          return dd;
        }).catch(function (e) {
          setStatus('顺序重排失败：' + e.message + '（可稍后重试完整同步）');
          return null;
        });
      }

      // 没有任何可同步内容——完整同步仍要做重排
      if (entries.length === 0) {
        doReorder().then(function (dd) {
          if (skippedKnown > 0) {
            var reordered = dd && dd.status === 'ok';
            var msg0 = '✅ 没有新内容\n\n已自动跳过 ' + skippedKnown + ' 条已收录的视频。\n' +
              (reordered ? ('顺序已按抖音收藏重排（共 ' + dd.total + ' 条），刷新视频页即生效。\n') : '') +
              '收藏夹有新增时，再点我同步即可。';
            setStatus(reordered
              ? ('没有新内容，顺序已按抖音收藏重排（共 ' + dd.total + ' 条）。')
              : '没有新内容（已自动跳过 ' + skippedKnown + ' 条已收录）。');
            alert(msg0);
          } else {
            var msg1 = '⚠️ 没找到视频\n\n请在抖音「收藏列表页」或「单个视频页」使用本按钮。';
            setStatus('没找到视频。请在抖音收藏列表页或单个视频页使用。');
            alert(msg1);
          }
          restoreBtn(); closeBar(6000);
        });
        return;
      }

      // 有内容，推送
      setStatus('发现 ' + entries.length + ' 条新内容（已自动跳过 ' + skippedKnown + ' 条已有），正在推送到入库 Worker…');
      gmFetch(W + '/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: entries }),
      }).then(function (r) {
        var d = r.data || {};
        var queued = (d.queued != null) ? d.queued : (d.created || 0);
        var skipped = (d.skipped || 0);
        var updated = (d.updated || 0);
        var summary =
          '✅ 同步完成\n\n' +
          '• 新增收录：' + queued + ' 条\n' +
          '• 自动跳过已收录：' + (skippedKnown + skipped) + ' 条\n' +
          (updated ? ('• 更新顺序/封面：' + updated + ' 条\n') : '') +
          '\n接下来会自动发生：\n' +
          '1. 视频页约 1–3 分钟上线（Worker 后台建页并部署）\n' +
          '2. 文字稿由守护进程在几分钟内自动转写并回填，无需再操作';
        setStatus('已接收 ' + queued + ' 条（跳过 ' + (skippedKnown + skipped) + ' 条已收录），视频页约 1-3 分钟上线，文字稿自动回填');
        // 完整同步：额外把抖音真实收藏顺序（order 按 DOM 从上到下）回传，整体重排 fav_order
        return doReorder().then(function (dd) {
          if (dd && dd.status === 'ok') {
            summary += '\n3. 已按抖音真实收藏顺序整体重排（共 ' + dd.total + ' 条），刷新即生效';
          } else if (isFull) {
            summary += '\n3. ⚠️ 顺序重排未完成，请稍后再点一次完整同步';
          }
          alert(summary);
        });
      }).catch(function (e) {
        var msgErr = '❌ 同步失败\n\n' + e.message + '\n\n请稍后重试；若持续失败，可能是网络环境限制了对外请求。';
        setStatus('同步失败：' + e.message);
        alert(msgErr);
      }).then(function () { restoreBtn(); closeBar(8000); });
    }

    // 关键：先立即开始扫描（消除"点了没反应"的空窗），known 在后台解析后用于跳过
    step();
    fetchKnown().then(function (set) { known = set; knownResolved = true; }).catch(function () { knownResolved = true; });
  }

  // 注入可拖动的浮动按钮（抖音是 SPA，轮询 + MutationObserver 兜底）
  // 两个按钮：增量同步（只抓新增）/ 完整同步（扫完整列表，补齐历史未收录）
  function injectButton() {
    makeBtn('dySyncBtn', '抖音收藏同步', 84, 'incremental');
    makeBtn('dySyncBtnFull', '抖音完整同步', 140, 'full');
  }

  function makeBtn(id, text, bottom, mode) {
    if (document.getElementById(id)) return;
    if (!document.body) return;
    var b = document.createElement('button');
    b.id = id;
    b.textContent = text;
    b.style.cssText = 'position:fixed;right:16px;bottom:' + bottom + 'px;z-index:2147483647;background:#7a2e2e;color:#fff;border:none;padding:11px 16px;border-radius:10px;font:14px/1.4 sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35);user-select:none;touch-action:none';

    // 拖动 vs 点击 区分：移动超过 4px 视为拖动，否则视为点击
    var down = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0;
    b.addEventListener('pointerdown', function (e) {
      down = true; moved = false; sx = e.clientX; sy = e.clientY;
      var r = b.getBoundingClientRect(); ox = r.left; oy = r.top;
      try { b.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    b.addEventListener('pointermove', function (e) {
      if (!down) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved && Math.hypot(dx, dy) > 4) moved = true;
      if (moved) {
        b.style.right = 'auto'; b.style.bottom = 'auto';
        b.style.left = (ox + dx) + 'px'; b.style.top = (oy + dy) + 'px';
      }
    });
    b.addEventListener('pointerup', function (e) {
      if (!down) return; down = false;
      if (!moved) { try { runSync(b, mode); } catch (err) { alert('同步出错：' + err.message); } }
    });

    document.body.appendChild(b);
  }

  injectButton();
  var t = 0;
  var iv = setInterval(function () { injectButton(); if (++t > 60) clearInterval(iv); }, 500);
  try {
    var obs = new MutationObserver(function () { injectButton(); });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}
})();
