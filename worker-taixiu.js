/**
 * NGON69 · TÀI XỈU — Cloudflare Worker (1 file, zero dependency)
 * Bàn: TÀI XỈU thường  —  nguồn: taixiu.apiquadautayshelby.vip
 * Deploy: dán vào Cloudflare Workers → Deploy. Xong.
 */

const CFG = {
  id: "@cskhzeuss9",
  game: "ngon69",
  mode: "taixiu",
  api: "https://taixiu.apiquadautayshelby.vip/api/luckydice/GetsoiCau",
  top: 1200,          // số kỳ lấy về để tính (API cho tối đa 10000)
  maxK: 12,           // độ dài mẫu cầu tối đa
  capTinCay: 56,      // trần độ tin cậy (bàn random thật, không thổi 80-90%)
};

/* ---------- utils ---------- */
const SIDE = (sum) => (sum >= 11 ? "T" : "X");
const name = (s) => (s === "T" ? "TÀI" : "XỈU");
const enc = (arr, from, to) => { let c = 0; for (let i = from; i < to; i++) c = (c << 1) | (arr[i] === "T" ? 1 : 0); return c; };
const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  },
});
const isBao = (d) => d[0] === d[1] && d[1] === d[2];

/* ---------- thời gian / độ trễ nguồn ---------- */
const VN_OFF = 7 * 3600e3;
const toEpoch = (t) => {
  const m = String(t || "").match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/);
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7] ? +m[7].slice(0, 3) : 0) - VN_OFF;
};
function cycleOf(rows) {
  const d = [];
  for (let i = Math.max(1, rows.length - 21); i < rows.length; i++) {
    if (rows[i].te != null && rows[i - 1].te != null) d.push((rows[i].te - rows[i - 1].te) / 1000);
  }
  if (!d.length) return 66;
  d.sort((a, b) => a - b);
  return d[Math.floor(d.length / 2)];
}
function timingOf(rows, offset) {
  const last = rows[rows.length - 1];
  const C = cycleOf(rows);
  const tre = last.te != null ? (Date.now() - last.te) / 1000 : null;
  // nguồn trễ hơn 1.35 chu kỳ => đã trôi qua 1 kỳ mà nguồn chưa có
  // nguồn luôn công bố kỳ sau khi kỳ đó đã chạy xong => kỳ đang mở = kỳ cuối + floor(trễ / chu kỳ), tối thiểu +1
  const auto = tre == null ? 1 : Math.max(1, Math.floor(tre / C));
  const shift = Math.min(3, Math.max(1, auto + (offset || 0)));
  return {
    chu_ky_giay: +C.toFixed(1),
    luc_ky_moi_nhat: last.t,
    do_tre_giay: tre == null ? null : +tre.toFixed(1),
    giay_con_lai: tre == null ? 0 : Math.max(0, Math.round(C - (tre % C))),
    phien_dang_mo: last.sid + shift,
    phien_tiep_theo: last.sid + shift,
    lech_ky: shift,
  };
}

/* ---------- tải dữ liệu ---------- */
async function loadHistory(top) {
  const url = `${CFG.api}?top=${top}&_=${Date.now()}`;
  const r = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
    cf: { cacheTtl: 0 },
  });
  if (!r.ok) throw new Error("upstream " + r.status);
  const raw = await r.json();
  if (!Array.isArray(raw) || !raw.length) throw new Error("empty upstream");
  const rows = raw
    .filter((x) => x && x.SessionId != null && x.FirstDice != null)
    .map((x) => ({
      sid: Number(x.SessionId),
      d: [Number(x.FirstDice), Number(x.SecondDice), Number(x.ThirdDice)],
      sum: x.DiceSum != null ? Number(x.DiceSum) : Number(x.FirstDice) + Number(x.SecondDice) + Number(x.ThirdDice),
      t: x.CreatedDate || null,
      te: toEpoch(x.CreatedDate),
    }))
    .sort((a, b) => a.sid - b.sid);
  for (const x of rows) x.side = SIDE(x.sum);
  return rows;
}

/* ---------- bộ đếm context (markov / mẫu cầu) ---------- */
function newMaps() { const m = {}; for (let o = 1; o <= CFG.maxK; o++) m[o] = new Map(); return m; }

function addRecord(maps, sides, idx) {
  for (let o = 1; o <= CFG.maxK; o++) {
    if (idx < o) break;
    const code = enc(sides, idx - o, idx);
    const m = maps[o];
    let e = m.get(code);
    if (!e) { e = [0, 0]; m.set(code, e); }
    e[sides[idx] === "T" ? 0 : 1]++;
  }
}

/* ---------- dự đoán ---------- */
function predictAt(sides, rows, i, maps) {
  // dự đoán sides[i] từ sides[0..i-1] — dùng maps đã build tới i
  const votes = [];
  const add = (w, v, note) => { if (v) votes.push({ w, v, note }); };
  const last = sides[i - 1];
  const n = i;

  // 1) bệt
  let st = 1;
  while (st < n && sides[i - 1 - st] === last) st++;
  add(1.15 + Math.min(st, 6) * 0.05, last === "T" ? 1 : -1, `bệt ${name(last)} ${st} tay`);

  // 2) cầu chu kỳ (p = 2..12)
  let cyc = null;
  for (let p = 2; p <= 12; p++) {
    if (n < 2 * p) break;
    let ok = true;
    for (let k = 0; k < p; k++) if (sides[n - 1 - k] !== sides[n - 1 - p - k]) { ok = false; break; }
    if (ok) { cyc = p; break; }
  }
  if (cyc) {
    let rep = 2;
    while (n >= (rep + 1) * cyc && eqBlock(sides, n, cyc, rep)) rep++;
    const nxt = sides[n - cyc];
    const label = cyc === 2 ? "cầu 1-1" : cyc === 3 ? "cầu 2-2" : cyc === 4 ? "cầu 3-3" : `cầu chu kỳ ${cyc}`;
    add(1.3 + Math.min(rep, 4) * 0.15, nxt === "T" ? 1 : -1, `${label} (lặp ${rep} lần)`);
  }

  // 3) mẫu lặp n-gram k = 3..12
  let ng = null;
  for (let k = 3; k <= CFG.maxK; k++) {
    if (n < k + 4) break;
    const e = maps[k].get(enc(sides, n - k, n));
    if (!e) continue;
    const [t, x] = e, tot = t + x;
    if (tot >= 5 && Math.abs(t - x) >= Math.max(2, tot * 0.15)) { ng = { k, t, x, tot }; break; }
  }
  if (ng) {
    const v = ng.t > ng.x ? 1 : -1;
    const ratio = Math.max(ng.t, ng.x) / ng.tot;
    add(0.9 + (ratio - 0.5) * 3, v, `mẫu ${ng.k} tay (${ng.tot} lần, ${Math.round(ratio * 100)}%)`);
  }

  // 4) markov bậc 1..3
  for (const o of [1, 2, 3]) {
    if (n < o + 15) continue;
    const e = maps[o].get(enc(sides, n - o, n));
    if (!e) continue;
    const [t, x] = e, tot = t + x;
    if (tot < 8) continue;
    const v = t > x ? 1 : -1;
    add(0.5 + Math.min(tot, 200) / 400 + Math.abs(t - x) / tot, v, `markov bậc ${o} (${tot} lần)`);
  }

  // 5) nghiêng / đảo nghiêng
  for (const w of [10, 20, 50, 120]) {
    if (n < w) continue;
    let t = 0;
    for (let k = n - w; k < n; k++) if (sides[k] === "T") t++;
    const p = t / w;
    add(0.35 + Math.abs(p - 0.5) * 2, p > 0.5 ? 1 : -1, null);
  }

  // 6) sau bão
  const lastD = rows[i - 1].d;
  if (isBao(lastD)) {
    // thống kê sau bão từ maps bậc 1 là đủ; nghiêng nhẹ về mặt đối lập xúc xắc bão
    add(0.4, lastD[0] >= 4 ? -1 : 1, `sau bão ${lastD[0]}-${lastD[0]}-${lastD[0]}`);
  }

  // 7) tổng chẵn/lẻ
  add(0.25, rows[i - 1].sum % 2 === 0 ? 1 : -1, null);

  // ---- trộn ----
  let score = 0, tw = 0, cau = null, bestW = 0;
  for (const v of votes) {
    score += v.w * v.v; tw += v.w;
    if (v.note && v.w > bestW) { bestW = v.w; cau = v.note; }
  }
  let pT = tw > 0 ? 0.5 + score / (2 * (tw + 2)) : 0.5;   // co về 0.5 theo lượng bằng chứng
  pT = 0.85 * pT + 0.15 * 0.5;                              // shrink tiếp
  const pred = pT >= 0.5 ? "T" : "X";
  let conf = Math.round(50 + Math.abs(pT - 0.5) * 100 * 0.9);
  conf = Math.max(50, Math.min(CFG.capTinCay, conf));
  return { pred, conf, cau: cau || "bàn chia đều — không có cầu rõ", pT };
}

function eqBlock(sides, n, p, rep) {
  // khối cuối p phần tử có trùng khối trước nó rep lần không
  for (let r = 1; r <= rep; r++) {
    for (let k = 0; k < p; k++) {
      const a = sides[n - 1 - k];
      const b = sides[n - 1 - r * p - k];
      if (a === undefined || b === undefined || a !== b) return false;
    }
  }
  return true;
}

/* ---------- build + predict ---------- */
function analyze(rows) {
  const sides = rows.map((r) => r.side);
  const n = sides.length;
  const maps = newMaps();
  for (let i = 1; i < n; i++) addRecord(maps, sides, i);
  return predictAt(sides, rows, n, maps);
}

/* ---------- backtest walk-forward (đo thật) ---------- */
function backtest(rows, window = 500) {
  const sides = rows.map((r) => r.side);
  const n = sides.length;
  if (n < 50) return null;
  const start = Math.max(30, n - window);
  const maps = newMaps();
  for (let i = 1; i < start; i++) addRecord(maps, sides, i);
  let ok = 0, tot = 0;
  const bins = {};
  for (let i = start; i < n; i++) {
    const p = predictAt(sides, rows, i, maps);
    const good = (p.pred === "T" && sides[i] === "T") || (p.pred === "X" && sides[i] === "X");
    tot++; if (good) ok++;
    const b = Math.min(58, p.conf);
    (bins[b] = bins[b] || [0, 0])[0]++;
    if (good) bins[b][1]++;
    addRecord(maps, sides, i);
  }
  return {
    so_ky_do: tot,
    dung: ok,
    do_chinh_xac: +(ok / tot * 100).toFixed(2),
    sai_so: +(Math.sqrt(0.25 / tot) * 100).toFixed(2),
    theo_do_tin_cay: Object.fromEntries(Object.entries(bins).sort((a, b) => a[0] - b[0]).map(([k, v]) => [k + "%", `${v[1]}/${v[0]} = ${(v[1] / v[0] * 100).toFixed(1)}%`])),
    ghi_chu: "walk-forward: mỗi kỳ chỉ dùng dữ liệu trước nó, không nhìn trước",
  };
}

/* ---------- output ---------- */
function buildPayload(rows, extra, off) {
  const last = rows[rows.length - 1];
  const p = analyze(rows);
  const tm = timingOf(rows, off || 0);
  const out = {
    id: CFG.id,
    game_ngon69: CFG.game,
    mode: CFG.mode,
    phien_truoc: last.sid,
    xuc_sac: last.d.join("-"),
    dice1: last.d[0],
    dice2: last.d[1],
    dice3: last.d[2],
    ket_qua: last.side === "T" ? "TÀI" : "XỈU",
    phien_tiep_theo: tm.phien_tiep_theo,
    du_doan: p.pred === "T" ? "TÀI" : "XỈU",
    do_tin_cay: p.conf,
    cau_hien_tai: p.cau,
    luc_ky_moi_nhat: tm.luc_ky_moi_nhat,
    do_tre_giay: tm.do_tre_giay,
    chu_ky_giay: tm.chu_ky_giay,
    giay_con_lai: tm.giay_con_lai,
    lech_ky: tm.lech_ky,
  };
  if (extra) {
    out.tong_ky_phan_tich = rows.length;
    out.tong_diem = last.sum;
    out.bao_hien_tai = isBao(last.d);
    out.p_true = +(p.pT * 100).toFixed(2);
    out.thong_ke = statsOf(rows);
  }
  return out;
}

function statsOf(rows) {
  const c = { "TÀI": 0, "XỈU": 0, "BÃO": 0 };
  for (const r of rows) {
    if (isBao(r.d)) c["BÃO"]++;
    if (r.side === "T") c["TÀI"]++; else c["XỈU"]++;
  }
  const n = rows.length;
  return { so_ky: n, ...c, ty_le_tai: +(c["TÀI"] / n * 100).toFixed(2), bao: c["BÃO"] };
}

/* ---------- router ---------- */
const ROUTES = ["/raw", "/", "/predict", "/api/predict", "/history", "/api/history", "/health", "/api/accuracy", "/thongke", "/debug", "/raw"];

function norm(pathname) {
  let p = pathname.toLowerCase().replace(/\/+$/, "");
  if (!p) p = "/";
  if (p === "/dudoan" || p === "/cau" || p === "/du-doan") return "/predict";
  if (p === "/lichsu" || p === "/ls") return "/history";
  if (p === "/heath" || p === "/healthz") return "/health";
  if (p === "/do_chinh_xac" || p === "/accuracy") return "/api/accuracy";
  return p;
}

export default {
  async fetch(request) {
    const u = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } });
    }
    const p = norm(u.pathname);
    const full = u.searchParams.get("full") === "1" || u.searchParams.get("full") === "true";
    const topq = parseInt(u.searchParams.get("sessions") || u.searchParams.get("top") || "", 10);
    const top = Number.isFinite(topq) && topq > 50 ? Math.min(topq, 10000) : CFG.top;

    if (p === "/") {
      return json({
        ok: true, api: `NGON69 · ${CFG.mode.toUpperCase()} · prediction API`,
        endpoints: ROUTES, vi_du: "/predict · /predict?full=1 · /history?limit=50 · /health · /api/accuracy",
      });
    }

    let rows;
    try {
      rows = await loadHistory(top);
    } catch (e) {
      return json({ ok: false, error: "không lấy được dữ liệu nguồn", chi_tiet: String(e && e.message || e) }, 502);
    }

    if (p === "/predict") {
      const off = parseInt(u.searchParams.get("offset") || "0", 10) || 0;
      const payload = buildPayload(rows, full, off);
      if (u.searchParams.get("log") !== "0") {
        const logMap = (globalThis.__NGON69_LOG ||= new Map());
        const arr = logMap.get(CFG.mode) || [];
        if (!arr.some((r) => r.phien === payload.phien_tiep_theo)) {
          arr.push({ phien: payload.phien_tiep_theo, du_doan: payload.du_doan, trang_thai: "wait", luc: new Date().toISOString() });
          if (arr.length > 500) arr.splice(0, arr.length - 500);
          logMap.set(CFG.mode, arr);
        }
      }
      return json(payload);
    }

    if (p === "/history") {
      const lim = Math.min(parseInt(u.searchParams.get("limit") || "50", 10) || 50, 2000);
      const newestFirst = u.searchParams.get("order") !== "oldest";
      let list = rows.slice(Math.max(0, rows.length - lim));
      if (newestFirst) list = list.slice().reverse();
      return json({
        ok: true, mode: CFG.mode, tong_ky: rows.length, tra_ve: list.length,
        thu_tu: newestFirst ? "moi_nhat_tren_cung" : "cu_nhat_truoc",
        history: list.map((r) => ({ phien: r.sid, xuc_sac: r.d.join("-"), tong: r.sum, ket_qua: r.side === "T" ? "TÀI" : "XỈU", bao: isBao(r.d) })),
      });
    }

    if (p === "/health") {
      const last = rows[rows.length - 1];
      return json({ ok: true, id: CFG.id, mode: CFG.mode, nguon: CFG.api, tong_ky: rows.length, phien_moi_nhat: last.sid, xuc_sac: last.d.join("-"), ket_qua: last.side === "T" ? "TÀI" : "XỈU", luc: new Date().toISOString() });
    }

    if (p === "/api/accuracy") {
      const bt = backtest(rows, parseInt(u.searchParams.get("window") || "500", 10) || 500);
      return json({ ok: true, mode: CFG.mode, tong_ky: rows.length, ...bt });
    }

    if (p === "/thongke") {
      // log dự đoán lưu trong bộ nhớ worker — chấm ✅/❌/⏳ khi kỳ đó ra
      const logMap = (globalThis.__NGON69_LOG ||= new Map());
      const key = CFG.mode;
      const arr = logMap.get(key) || [];
      const byId = new Map(rows.map((r) => [r.sid, r]));
      for (const rec of arr) {
        if (rec.trang_thai !== "wait") continue;
        const r = byId.get(rec.phien);
        if (r) {
          const t = r.side === "T" ? "TÀI" : "XỈU";
          rec.trang_thai = t === rec.du_doan ? "ok" : "fail";
          rec.thuc_te = t;
        }
      }
      const rowsOut = arr.slice().reverse().map((r) => ({
        dong: `${r.phien} ${r.du_doan} ${r.trang_thai === "ok" ? "✅" : r.trang_thai === "fail" ? "❌" : "⏳"}`,
        phien: r.phien, du_doan: r.du_doan, trang_thai: r.trang_thai === "ok" ? "✅" : r.trang_thai === "fail" ? "❌" : "⏳",
      }));
      const dung = arr.filter((r) => r.trang_thai === "ok").length;
      const sai = arr.filter((r) => r.trang_thai === "fail").length;
      return json({
        ok: true, mode: CFG.mode, tong_du_doan_da_luu: arr.length, dung, sai,
        dang_cho: arr.filter((r) => r.trang_thai === "wait").length,
        do_chinh_xac: dung + sai ? +(dung / (dung + sai) * 100).toFixed(2) : null,
        dong: rowsOut.map((r) => r.dong),
      });
    }

    if (p === "/debug") {
      return json({ ok: true, mode: CFG.mode, nguon: CFG.api, top, tong_ky: rows.length, ky_dau: rows[0].sid, ky_cuoi: rows[rows.length - 1].sid, routes: ROUTES });
    }

    if (p === "/raw" || p === "/debug-raw") {
      const last = rows[rows.length - 1];
      const tm = timingOf(rows, 0);
      return json({ ok: true, mode: CFG.mode, nguon: CFG.api, server_now_vn: new Date(Date.now() + VN_OFF).toISOString().slice(0, 19),
        ky_moi_nhat_tren_nguon: { phien: last.sid, xuc_sac: last.d.join("-"), tong: last.sum, ket_qua: last.side === "T" ? "TÀI" : "XỈU", luc: last.t },
        ...tm, tong_ky: rows.length });
    }

    // ghi log dự đoán mỗi lần gọi /predict
    return json({ ok: false, error: "not found", endpoints: ROUTES }, 404);
  },
};
