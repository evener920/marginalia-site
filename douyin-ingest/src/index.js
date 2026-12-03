// marginalia-douyin-ingest
// 接收书签 POST 来的抖音收藏列表，自动建视频页 + 拉封面 + 提交到 GitHub
// （提交触发 pages.yml 自动构建部署）。
//
// 设计要点（针对大批量，如一次 400+ 条）：
//   - 接受请求后立即返回 202，重活在 ctx.waitUntil 后台跑，避免书签 fetch 超时。
//   - 批量并发创建 blob（不再串行），大幅压缩墙钟时间。
//   - 每批单独提交一次 commit + 更新索引，所以中途被平台掐断也能「断点续传」：
//     重跑书签会把已入库的 id 去重跳过，只补剩下的。

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  let out = "";
  for (let i = 0; i < bin.length; i += 3) {
    const a = bin.charCodeAt(i);
    const b = bin.charCodeAt(i + 1);
    const c = bin.charCodeAt(i + 2);
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | (b >> 4)];
    out += b ? B64[((b & 15) << 2) | (c >> 6)] : "=";
    out += c ? B64[c & 63] : "=";
  }
  return out;
}

function utf8ToBase64(str) {
  return bytesToBase64(new TextEncoder().encode(str));
}

// 抖音封面可能是 // 协议相对地址或完整 https，统一规整成可直连的 https URL
function coverToUrl(raw) {
  const c = (raw || "").toString().trim();
  if (!c) return "";
  if (c.startsWith("//")) return "https:" + c;
  if (/^https?:\/\//.test(c)) return c;
  return "";
}

// 提取视频 id（15+ 位数字），多处复用
function vidOf(e) {
  return String((e && e.id) || "").match(/\d{15,}/)?.[0];
}

// 读取仓库里某个 JSON 文件，不存在或损坏返回 null
async function readJson(env, path) {
  const r = await ghFetch(env, `/contents/${path}?ref=${env.BRANCH}`);
  if (!r.ok) return null;
  try {
    const data = await r.json();
    return JSON.parse(Buffer.from(data.content, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

// 与 tools/import_douyin.py 的 slugify 保持一致：白名单保留 CJK/字母/数字/_
function slugify(title) {
  const s = (title || "").normalize("NFC");
  let out = s.replace(/[^\w一-鿿豈-﫿]+/g, "-");
  out = out.replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  return (out || "douyin-video").slice(0, 60);
}

function todayStamp() {
  const now = new Date();
  const tz = "Asia/Shanghai";
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  // en-GB + hour12:false 直接给出 24 小时制 "HH:MM:SS"，无需再 new Date() 解析（那会产出 NaN）
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).format(now);
  return { date, datetime: `${date} ${time} +08:00` };
}

function ghFetch(env, path, method = "GET", body) {
  const headers = {
    Authorization: `Bearer ${env.GH_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "marginalia-douyin-ingest",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (body) headers["Content-Type"] = "application/json";
  return fetch(`https://api.github.com/repos/${env.REPO_OWNER}/${env.REPO_NAME}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function getIndex(env) {
  const r = await ghFetch(env, `/contents/${env.INDEX_PATH}?ref=${env.BRANCH}`);
  if (r.status === 404) return {};
  if (!r.ok) throw new Error(`读索引失败: ${r.status}`);
  const data = await r.json();
  return JSON.parse(Buffer.from(data.content, "base64").toString("utf8"));
}

async function getBaseTreeSha(env, commitSha) {
  const tree = await ghFetch(env, `/git/trees/${commitSha}`);
  if (!tree.ok) throw new Error(`读树失败: ${tree.status}`);
  const treeData = await tree.json();
  return treeData.sha;
}

async function createBlob(env, contentBase64) {
  const r = await ghFetch(env, `/git/blobs`, "POST", {
    content: contentBase64,
    encoding: "base64",
  });
  if (!r.ok) throw new Error(`建 blob 失败: ${r.status}`);
  return (await r.json()).sha;
}

// 注意：抖音封面带防盗链/签名，Worker 服务端 fetch 拿不到真图（常返回极小占位响应）。
// 因此不再在服务端拉图，而是把书签抓到的「抖音原始封面 URL」直接写进视频页，
// 由用户浏览器直连抖音 CDN 加载（浏览器上下文通常能绕过服务端拉不到的防盗链）。
// 把任意字符串安全转成 YAML 双引号标量：转义反斜杠/双引号，换行与多余空白压成空格。
// 抖音标题常含 #、@、换行等 YAML 不安全字符，不引号化会让整段 front matter 解析失败。
function yamlQuote(s) {
  if (s == null) s = "";
  s = String(s).replace(/\r/g, " ").replace(/\n/g, " ").replace(/\s+/g, " ").trim();
  s = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${s}"`;
}

function buildMd(title, vid, posterRel) {
  const { datetime } = todayStamp();
  const poster = posterRel ? `poster: ${posterRel}\n` : "";
  return (
    `---\n` +
    `layout: video\n` +
    `title: ${yamlQuote(title)}\n` +
    `date: ${datetime}\n` +
    `douyin_id: ${vid}\n` +
    `tags:\n  - douyin\n` +
    `${poster}` +
    `---\n\n` +
    `（正文可选：可在此写几句推荐语、金句摘录等。）\n`
  );
}

function cors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

// 文稿按 backfill_transcripts.py 的同一格式注入，保证幂等一致。
// 正文做 HTML 转义（与 Python 的 html.escape 对齐：转 & < >）。
function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function transcriptSection(text) {
  const safe = escHtml(text);
  return (
    `\n<!-- transcript-block -->\n` +
    `<details class="transcript">\n` +
    `  <summary>Transcript · 文字稿</summary>\n` +
    `  <div class="transcript-text">${safe}</div>\n` +
    `</details>\n`
  );
}

// 把转写文稿追加进某个视频页（幂等：已有 transcript-block 直接跳过）。
// 使用 GitHub Contents API 的 PUT（带文件 sha）自动建提交，比手工建树简洁。
// 返回 {status: "ok"|"skipped"|"pending"|"error"}，守护进程据此决定是否重试。
async function appendTranscript(env, file, text) {
  const enc = encodeURIComponent(file);
  const path = `_videos/${enc}`;
  const getR = await ghFetch(env, `/contents/${path}?ref=${env.BRANCH}`);
  if (getR.status === 404) return { status: "pending" }; // 视频页还没建好，下轮再试
  if (!getR.ok) return { status: "error", error: `读文件失败 ${getR.status}` };
  const data = await getR.json();
  const existing = Buffer.from(data.content, "base64").toString("utf8");
  if (existing.includes("transcript-block")) return { status: "skipped" }; // 已有文稿
  const newContent =
    existing.replace(/\s*$/, "") + transcriptSection(text);
  const putR = await ghFetch(env, `/contents/${path}`, "PUT", {
    message: `content(douyin): 回填 ${file} 文字稿 (via douyin-ingest)`,
    content: utf8ToBase64(newContent),
    sha: data.sha,
    branch: env.BRANCH,
  });
  if (!putR.ok) {
    // 并发冲突或刚好被写入：再读一次确认是否已有文稿
    const r2 = await ghFetch(env, `/contents/${path}?ref=${env.BRANCH}`);
    if (r2.ok) {
      const c2 = Buffer.from((await r2.json()).content, "base64").toString("utf8");
      if (c2.includes("transcript-block")) return { status: "skipped" };
    }
    return { status: "error", error: `写文件失败 ${putR.status}` };
  }
  return { status: "ok" };
}

const CHUNK = 20; // 每批提交条数

// 处理一批（上限 CHUNK 条）：并发建 blob → 建树 → 提交 → 更新 ref，并把索引写进本次树。
async function processChunk(env, chunk, index, baseCommitSha, date) {
  const baseTreeSha = await getBaseTreeSha(env, baseCommitSha);
  const needCover = []; // 书签未传封面的视频，入队待异步补（VPS 守护进程用本地 DTK 解析后回填）

  // 每条视频独立并发：拉封面 + 建视频页 blob
  const tasks = chunk.map(async (e) => {
    const vid = String(e.id || "").match(/\d{15,}/)?.[0];
    if (!vid) return null;
    if (index[vid]) return null; // 已被更早批次写入，跳过
    const title = (e.title || `抖音视频 ${vid}`).slice(0, 120);
    const slug = slugify(title);
    const fname = `${date}-${slug}.md`;
    // 直接采用书签传来的抖音原始封面 URL（http(s)），不再服务端拉图
    let posterRel = "";
    const coverRaw = (e.cover || "").toString().trim();
    if (coverRaw.startsWith("//")) posterRel = "https:" + coverRaw;
    else if (/^https?:\/\//.test(coverRaw)) posterRel = coverRaw;
    if (!posterRel) needCover.push(vid); // 无封面 → 入队待补
    const mdSha = await createBlob(env, utf8ToBase64(buildMd(title, vid, posterRel)));
    const parts = [{ path: `_videos/${fname}`, mode: "100644", type: "blob", sha: mdSha }];
    index[vid] = fname; // 写入索引（内存），后续批次据此去重
    return parts;
  });

  const results = await Promise.all(tasks);
  if (needCover.length) {
    await Promise.all(needCover.map((v) => env.STATS.put("cover_todo:" + v, v)));
  }
  const treeEntries = results.filter(Boolean).flat();
  if (treeEntries.length === 0) return baseCommitSha; // 整批都跳过了

  // 把最新索引一并提交，保证进度持久化（中途被掐也能续传）
  const idxSha = await createBlob(env, utf8ToBase64(JSON.stringify(index, null, 2)));
  treeEntries.push({ path: env.INDEX_PATH, mode: "100644", type: "blob", sha: idxSha });

  const treeR = await ghFetch(env, `/git/trees`, "POST", {
    base_tree: baseTreeSha,
    tree: treeEntries,
  });
  if (!treeR.ok) throw new Error(`建树失败: ${treeR.status}`);
  const treeSha = (await treeR.json()).sha;

  const commitR = await ghFetch(env, `/git/commits`, "POST", {
    message: `chore: 自动导入 ${treeEntries.length - 1} 条抖音视频 (via douyin-ingest)`,
    tree: treeSha,
    parents: [baseCommitSha],
  });
  if (!commitR.ok) throw new Error(`建提交失败: ${commitR.status}`);
  const newCommit = (await commitR.json()).sha;

  // force:false → 若期间分支被别人（或上一次重试）推动，会非快进失败，安全不覆盖
  const refR = await ghFetch(env, `/git/refs/heads/${env.BRANCH}`, "PATCH", {
    sha: newCommit,
    force: false,
  });
  if (!refR.ok) throw new Error(`更新分支失败: ${refR.status}`);
  return newCommit;
}

// 同步日志：每次 /ingest 追加一条（哪怕无新增也留痕），保留最近 50 条。
// 解决「分不清没干活 vs 干了但没货」——事后随时可查每次同步的结果。
async function readSyncLog(env) {
  const r = await ghFetch(env, `/contents/_data/douyin_sync_log.json?ref=${env.BRANCH}`);
  if (!r.ok) return [];
  try {
    return JSON.parse(Buffer.from((await r.json()).content, "base64").toString("utf8"));
  } catch {
    return [];
  }
}

// 增量合并：只把「本次新增」追加进顺序/封面映射，绝不整文件覆盖。
// 顺序用单调排序键（越小越靠前）：新内容取「当前最小值 - N」，自然排到顶部，
// 且跨多次同步不会与历史值冲突（旧值一律保持不动，站点 videos.md 按值升序即正确）。
async function writeDataFiles(env, newEntries, syncEntry) {
  const refR = await ghFetch(env, `/git/refs/heads/${env.BRANCH}`);
  if (!refR.ok) throw new Error(`读分支失败: ${refR.status}`);
  let baseSha = (await refR.json()).object.sha;
  const baseTreeSha = await getBaseTreeSha(env, baseSha);

  const treeEntries = [];

  if (newEntries.length) {
    const existingOrder = (await readJson(env, "_data/douyin_fav_order.json")) || {};
    const existingCovers = (await readJson(env, "_data/douyin_covers.json")) || {};

    // 封面：合并新增，保留已有
    const covers = Object.assign({}, existingCovers);
    for (const e of newEntries) {
      const vid = vidOf(e); if (!vid) continue;
      const cu = coverToUrl(e.cover);
      if (cu) covers[vid] = cu;
    }

    // 顺序：新增排到顶部（值小于现有最小），不改动已有条目
    const favOrder = Object.assign({}, existingOrder);
    const vals = Object.values(favOrder).filter((v) => typeof v === "number");
    const minVal = vals.length ? Math.min.apply(null, vals) : 0;
    const start = minVal - newEntries.length; // i=0 最小→顶部；全部 < 现有最小值
    newEntries.forEach((e, i) => {
      const vid = vidOf(e); if (!vid) return;
      if (favOrder[vid] != null) return;
      favOrder[vid] = start + i;
    });

    syncEntry.order = Object.keys(favOrder).length;
    syncEntry.covers = Object.keys(covers).length;

    const orderSha = await createBlob(env, utf8ToBase64(JSON.stringify(favOrder, null, 2)));
    treeEntries.push({ path: "_data/douyin_fav_order.json", mode: "100644", type: "blob", sha: orderSha });
    const coversSha = await createBlob(env, utf8ToBase64(JSON.stringify(covers, null, 2)));
    treeEntries.push({ path: "_data/douyin_covers.json", mode: "100644", type: "blob", sha: coversSha });
  } else {
    // 无新增：顺序/封面不动，仅回填统计用于留痕
    const o = await readJson(env, "_data/douyin_fav_order.json");
    const c = await readJson(env, "_data/douyin_covers.json");
    syncEntry.order = o ? Object.keys(o).length : 0;
    syncEntry.covers = c ? Object.keys(c).length : 0;
  }

  // 同步日志：总是追加一条（哪怕无新增也留痕），保留最近 50 条
  const log = await readSyncLog(env);
  log.unshift(syncEntry);
  const logSha = await createBlob(
    env,
    utf8ToBase64(JSON.stringify(log.slice(0, 50), null, 2))
  );
  treeEntries.push({ path: "_data/douyin_sync_log.json", mode: "100644", type: "blob", sha: logSha });

  const treeR = await ghFetch(env, `/git/trees`, "POST", {
    base_tree: baseTreeSha,
    tree: treeEntries,
  });
  if (!treeR.ok) throw new Error(`建树失败: ${treeR.status}`);
  const treeSha = (await treeR.json()).sha;
  const commitR = await ghFetch(env, `/git/commits`, "POST", {
    message: `data: 抖音增量同步 新增${syncEntry.created}/跳过${syncEntry.skipped}/在册${syncEntry.order} (via douyin-ingest)`,
    tree: treeSha,
    parents: [baseSha],
  });
  if (!commitR.ok) throw new Error(`建提交失败: ${commitR.status}`);
  const newCommit = (await commitR.json()).sha;
  const refR2 = await ghFetch(env, `/git/refs/heads/${env.BRANCH}`, "PATCH", {
    sha: newCommit,
    force: false,
  });
  if (!refR2.ok) throw new Error(`更新分支失败: ${refR2.status}`);
  return newCommit;
}

// 按书签扫描到的「抖音真实收藏顺序」整体重排 fav_order。
// ids：抖音收藏页 DOM 从上到下的 id 顺序（顶部 = 最新收藏）。扫描到但已在原
// fav_order 里缺失的（如已从抖音删除但保留在站内）追加到末尾、保持原相对顺序。
// 这样 marginalia 的顺序就与你在抖音里看到的收藏顺序完全一致。
async function rewriteFavOrder(env, ids) {
  // 完整同步时脚本先 POST /ingest（后台异步分批提交），紧接着 POST /reorder，
  // 两个 git 写入会抢同一个分支引用：PATCH ref 非快进会返回 409。
  // 这里把「读 ref → 建树 → 建提交 → 更新 ref」整个包进重试循环，
  // 每次冲突后重新读最新 ref 重建，保证最终一定能写进去。
  const idSet = new Set(ids);
  const errors = [];
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const refR = await ghFetch(env, `/git/refs/heads/${env.BRANCH}`);
      if (!refR.ok) throw new Error(`读分支失败: ${refR.status}`);
      const baseSha = (await refR.json()).object.sha;
      const baseTreeSha = await getBaseTreeSha(env, baseSha);
      const existing = (await readJson(env, "_data/douyin_fav_order.json")) || {};
      const favOrder = {};
      // 扫描到的按位置 0,1,2... 排（值越小越靠前 = 顶部 = 最新收藏）
      ids.forEach((vid, i) => { if (vid) favOrder[vid] = i; });
      // 未在扫描列表但原已存在的（已删收藏仍保留）：追加到底部，保持原相对顺序
      const leftover = Object.keys(existing)
        .filter((v) => !idSet.has(v))
        .sort((a, b) => (existing[a] - existing[b]));
      let k = ids.length;
      leftover.forEach((vid) => { favOrder[vid] = k++; });
      const sha = await createBlob(env, utf8ToBase64(JSON.stringify(favOrder, null, 2)));
      const treeR = await ghFetch(env, `/git/trees`, "POST", {
        base_tree: baseTreeSha,
        tree: [{ path: "_data/douyin_fav_order.json", mode: "100644", type: "blob", sha }],
      });
      if (!treeR.ok) throw new Error(`建树失败: ${treeR.status}`);
      const treeSha = (await treeR.json()).sha;
      const commitR = await ghFetch(env, `/git/commits`, "POST", {
        message: `data: 按抖音收藏顺序重排 fav_order (via douyin-ingest)`,
        tree: treeSha,
        parents: [baseSha],
      });
      if (!commitR.ok) throw new Error(`建提交失败: ${commitR.status}`);
      const newCommit = (await commitR.json()).sha;
      const refR2 = await ghFetch(env, `/git/refs/heads/${env.BRANCH}`, "PATCH", {
        sha: newCommit,
        force: false,
      });
      if (!refR2.ok) throw new Error(`更新分支冲突: ${refR2.status}`);
      return { status: "ok", total: Object.keys(favOrder).length, attempts: attempt };
    } catch (err) {
      errors.push(`第${attempt}次: ${err.message || err}`);
      if (attempt < 5) await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(errors.join(" | "));
}

async function processAll(env, toProcess, index, startSha) {
  const { date } = todayStamp();
  let baseSha = startSha;
  if (!baseSha) {
    const refR = await ghFetch(env, `/git/refs/heads/${env.BRANCH}`);
    if (!refR.ok) throw new Error(`读分支失败: ${refR.status}`);
    baseSha = (await refR.json()).object.sha;
  }
  let done = 0;
  for (let i = 0; i < toProcess.length; i += CHUNK) {
    const chunk = toProcess.slice(i, i + CHUNK);
    baseSha = await processChunk(env, chunk, index, baseSha, date);
    done += chunk.length;
    console.log(`[douyin-ingest] 进度 ${done}/${toProcess.length}`);
  }
  console.log(`[douyin-ingest] 完成，共导入 ${Object.keys(index).length} 条索引`);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors() });
    }
    if (url.pathname === "/ingest" && request.method === "POST") {
      try {
        const body = await request.json();
        const entries = body.entries || [];
        if (!Array.isArray(entries) || entries.length === 0) {
          return new Response(JSON.stringify({ created: 0, skipped: 0, error: "空列表" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...cors() },
          });
        }

        const index = await getIndex(env);

        // 增量去重：已在索引里或非法 id 算 skipped，其余为「本次新增」
        const toProcess = [];
        let skipped = 0;
        for (const e of entries) {
          const vid = vidOf(e);
          if (!vid || index[vid]) {
            skipped++;
            continue;
          }
          toProcess.push(e);
        }

        // 顺序/封面改为「增量合并」（见 writeDataFiles）：书签只需发送本次新增，
        // 不必每次都滚动全量重传，Worker 也只在册条目上追加新内容。

        // 立刻回 202，重活在后台跑；书签不会因等待而超时
        ctx.waitUntil(
          (async () => {
            try {
              const { datetime } = todayStamp();
              const syncEntry = {
                ts: datetime,
                received: entries.length,
                created: toProcess.length,
                skipped,
                order: 0,
                covers: 0,
              };
              const newSha = await writeDataFiles(env, toProcess, syncEntry);
              const startSha = newSha || (await (async () => {
                const r = await ghFetch(env, `/git/refs/heads/${env.BRANCH}`);
                if (!r.ok) throw new Error(`读分支失败: ${r.status}`);
                return (await r.json()).object.sha;
              })());
              if (toProcess.length) {
                await processAll(env, toProcess, index, startSha);
                // 维护 KV 总视频数（用于 /stats 的 total）
                const cur = parseInt(await env.STATS.get("total")) || 0;
                await env.STATS.put("total", String(cur + toProcess.length));
              }
            } catch (err) {
              console.error("[douyin-ingest] 后台任务失败:", err.message);
            }
          })()
        );

        return new Response(
          JSON.stringify({
            queued: toProcess.length,
            skipped,
            updated: toProcess.length,
            message: "已接收增量更新，正在后台合并顺序/封面并导入新视频，约 1-3 分钟后刷新站点查看",
          }),
          { status: 202, headers: { "Content-Type": "application/json", ...cors() } }
        );
      } catch (err) {
        return new Response(
          JSON.stringify({ created: 0, skipped: 0, error: String(err.message || err) }),
          { status: 500, headers: { "Content-Type": "application/json", ...cors() } }
        );
      }
    }
    if (url.pathname === "/known" && request.method === "GET") {
      try {
        const index = await getIndex(env);
        return new Response(JSON.stringify({ ids: Object.keys(index) }), {
          headers: { "Content-Type": "application/json", ...cors() },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ids: [], error: String(err.message || err) }), {
          status: 500,
          headers: { "Content-Type": "application/json", ...cors() },
        });
      }
    }

    if (url.pathname === "/transcript" && request.method === "POST") {
      // 仅限持有共享 token 的 VPS 守护进程调用，避免被滥用往视频页写垃圾
      const t = url.searchParams.get("t");
      if (!t || t !== env.TRANSCRIPT_TOKEN) {
        return new Response(JSON.stringify({ status: "unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      try {
        const body = await request.json();
        const id = String(body.id || "");
        const file = String(body.file || "");
        const text = String(body.text || "");
        if (!file || !text) {
          return new Response(JSON.stringify({ status: "bad_request" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        const res = await appendTranscript(env, file, text);
        // 标记该视频已有文稿（幂等），供 /stats 统计 transcribed。
        // ok=新写入 / skipped=已有文稿 都算「已转写」；pending/error 不计。
        if (res.status === "ok" || res.status === "skipped") {
          ctx.waitUntil(env.STATS.put("tr:" + id, "1"));
        }
        return new Response(JSON.stringify(res), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ status: "error", error: String(err.message || err) }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    if (url.pathname === "/skip-report" && request.method === "POST") {
      // 仅限持有共享 token 的 VPS 守护进程调用，上报「永久跳过」数（超长/无音轨/源已删）。
      const t = url.searchParams.get("t");
      if (!t || t !== env.TRANSCRIPT_TOKEN) {
        return new Response(JSON.stringify({ status: "unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      try {
        const body = await request.json();
        const skipped = parseInt(body.skipped);
        if (!Number.isNaN(skipped)) await env.STATS.put("skipped", String(skipped));
        return new Response(JSON.stringify({ status: "ok", skipped }), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ status: "error", error: String(err.message || err) }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    if (url.pathname === "/cover-todo" && request.method === "GET") {
      // 仅限持有共享 token 的 VPS 守护进程调用：返回待补封面视频 id 列表。
      const t = url.searchParams.get("t");
      if (!t || t !== env.TRANSCRIPT_TOKEN) {
        return new Response(JSON.stringify({ status: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" },
        });
      }
      try {
        const listed = await env.STATS.list({ prefix: "cover_todo:" });
        const ids = listed.keys.map((k) => k.name.replace("cover_todo:", ""));
        return new Response(JSON.stringify({ ids }), {
          headers: { "Content-Type": "application/json", ...cors() },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err.message || err) }), {
          status: 500, headers: { "Content-Type": "application/json", ...cors() },
        });
      }
    }

    if (url.pathname === "/cover" && request.method === "POST") {
      // 仅限持有共享 token 的 VPS 守护进程调用：把解析出的封面 URL 写回视频页 front matter。
      const t = url.searchParams.get("t");
      if (!t || t !== env.TRANSCRIPT_TOKEN) {
        return new Response(JSON.stringify({ status: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" },
        });
      }
      try {
        const body = await request.json();
        const vid = String(body.id || "");
        const coverUrl = String(body.url || "");
        if (!/^\d{15,}$/.test(vid) || !/^https?:\/\//.test(coverUrl)) {
          return new Response(JSON.stringify({ status: "badparams" }), {
            status: 400, headers: { "Content-Type": "application/json" },
          });
        }
        const idx = await getIndex(env);
        const fname = idx[vid];
        if (!fname) {
          await env.STATS.delete("cover_todo:" + vid); // id 不在索引，清队列避免反复重试
          return new Response(JSON.stringify({ status: "noindex" }), {
            status: 404, headers: { "Content-Type": "application/json" },
          });
        }
        const gr = await ghFetch(env, `/contents/_videos/${encodeURIComponent(fname)}?ref=${env.BRANCH}`);
        if (!gr.ok) {
          return new Response(JSON.stringify({ status: "fetchfail", code: gr.status }), {
            status: 502, headers: { "Content-Type": "application/json" },
          });
        }
        const gj = await gr.json();
        const sha = gj.sha;
        const txt = Buffer.from(gj.content, "base64").toString("utf8");
        if (/^poster:/m.test(txt)) {
          // 已有封面（可能手动补过），直接清队列
          await env.STATS.delete("cover_todo:" + vid);
          return new Response(JSON.stringify({ status: "skipped" }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        const newTxt = txt.replace(/^(douyin_id:\s*\S+\n)/m, `$1poster: ${coverUrl}\n`);
        const pr = await ghFetch(env, `/contents/_videos/${encodeURIComponent(fname)}`, "PUT", {
          message: `content(douyin): 自动补封面 (via douyin-ingest)`,
          content: utf8ToBase64(newTxt),
          sha,
          branch: env.BRANCH,
        });
        if (!pr.ok) {
          return new Response(JSON.stringify({ status: "putfail", code: pr.status }), {
            status: 502, headers: { "Content-Type": "application/json" },
          });
        }
        await env.STATS.delete("cover_todo:" + vid);
        return new Response(JSON.stringify({ status: "ok" }), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(JSON.stringify({ status: "error", error: String(err.message || err) }), {
          status: 500, headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/reorder" && request.method === "POST") {
      // 仅限持有共享 token 的书签完整同步调用：用抖音真实扫描顺序整体重写 fav_order。
      const t = url.searchParams.get("t");
      const REORDER_T = env.REORDER_TOKEN || "mg-reorder-7f3a";
      if (!t || t !== REORDER_T) {
        return new Response(JSON.stringify({ status: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...cors() },
        });
      }
      try {
        const body = await request.json();
        const ids = Array.isArray(body.ids)
          ? body.ids.map(String).filter((x) => /^\d{15,}$/.test(x))
          : [];
        if (ids.length === 0) {
          return new Response(JSON.stringify({ status: "bad_request" }), {
            status: 400, headers: { "Content-Type": "application/json", ...cors() },
          });
        }
        const res = await rewriteFavOrder(env, ids);
        return new Response(JSON.stringify(res), {
          headers: { "Content-Type": "application/json", ...cors() },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ status: "error", error: String(err.message || err) }),
          { status: 500, headers: { "Content-Type": "application/json", ...cors() } }
        );
      }
    }

    if (url.pathname === "/stats" && request.method === "GET") {
      try {
        const total = parseInt(await env.STATS.get("total")) || 0;
        // transcribed = 已转写视频 id 集合的大小（自愈：守护进程每轮对已有视频
        // POST /transcript 返回 skipped 会自动 put tr:<id>，集合逐步补全）。
        const listed = await env.STATS.list({ prefix: "tr:" });
        const transcribed = listed.keys.length;
        // skipped = 守护进程经 MAX_FAIL 后永久跳过的视频数（超长/无音轨/源已删），
        // 由 /skip-report 上报，用于前端如实标注「不可自动转写」而非显示卡住。
        const skipped = parseInt(await env.STATS.get("skipped")) || 0;
        return new Response(
          JSON.stringify({ total, transcribed, skipped, ts: Date.now() }),
          { headers: { "Content-Type": "application/json", ...cors() } }
        );
      } catch (err) {
        return new Response(
          JSON.stringify({ error: String(err.message || err) }),
          { status: 500, headers: { "Content-Type": "application/json", ...cors() } }
        );
      }
    }

    return new Response("marginalia-douyin-ingest alive", {
      headers: { "Content-Type": "text/plain" },
    });
  },
};
