const express = require("express");
const path = require("path");
const app = express();

const KEY = process.env.ODDS_API_KEY;
const AFKEY = process.env.API_FOOTBALL_KEY;
const SPORTS = (process.env.SPORTS || "soccer_epl,soccer_uefa_champs_league,basketball_nba").split(",");
const REGIONS = process.env.REGIONS || "eu";
const TTL = (parseInt(process.env.CACHE_MINUTES) || 180) * 60000;
const DAYS = parseInt(process.env.DAYS_AHEAD) || 3;
const MIN_BOOKS = parseInt(process.env.MIN_BOOKS) || 3;
const BASKET_MARKETS = process.env.BASKET_MARKETS || "h2h,spreads,totals";
const TZ = process.env.TZ_NAME || "America/Bogota";
const W = process.env.MODEL_WEIGHT !== undefined ? parseFloat(process.env.MODEL_WEIGHT) : 0.4;
const now = new Date();
const SEASON = parseInt(process.env.SEASON) || (now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1);
const LEAGUES = { soccer_epl: 39, soccer_uefa_champs_league: 2, soccer_spain_la_liga: 140, soccer_italy_serie_a: 135, soccer_germany_bundesliga: 78, soccer_france_ligue_one: 61, soccer_uefa_europa_league: 3, soccer_uefa_europa_conf_league: 848 };
let cache = { t: 0, data: null };

const fs = require("fs");
const PUB = path.join(__dirname, "public");
if (fs.existsSync(PUB)) app.use(express.static(PUB));
else app.get("/", (q, r) => r.sendFile(path.join(__dirname, "index.html")));

/* ---------- API-Football ---------- */
const memo = new Map();
const tables = new Map();
async function af(q, ttl) {
  const hit = memo.get(q);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  const r = await fetch("https://v3.football.api-sports.io" + q, { headers: { "x-apisports-key": AFKEY } });
  if (!r.ok) throw new Error("API-Football " + r.status);
  const j = await r.json();
  if (j.errors && Object.keys(j.errors).length) throw new Error("API-Football: " + JSON.stringify(j.errors));
  memo.set(q, { t: Date.now(), v: j.response || [] });
  return j.response || [];
}
async function table(sp) {
  const id = LEAGUES[sp];
  if (!id || !AFKEY) return null;
  const rows = await af(`/standings?league=${id}&season=${SEASON}`, 12 * 3600e3);
  const teams = [];
  for (const e of rows) for (const g of e.league.standings) for (const t of g) teams.push(t);
  tables.set(sp, teams);
  return teams;
}
const STOP = new Set(["fc", "afc", "cf", "sc", "ac", "as", "ss", "club", "the", "calcio", "sv", "fk", "de"]);
function norm(s) {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w && !STOP.has(w));
}
function findTeam(tbl, name) {
  const a = norm(name);
  let best = null, bs = 0;
  for (const t of tbl) {
    const b = norm(t.team.name);
    const inter = a.filter(w => b.some(x => x === w || x.startsWith(w) || w.startsWith(x))).length;
    if (inter !== Math.min(a.length, b.length) || !inter) continue;
    const s = inter / Math.max(a.length, b.length);
    if (s > bs) { bs = s; best = t; }
  }
  return best;
}
function stats(tbl, h, a) {
  const H = findTeam(tbl, h), A = findTeam(tbl, a);
  if (!H || !A) return null;
  let hp = 0, hg = 0, ap = 0, ag = 0;
  for (const t of tbl) { hp += t.home.played; hg += t.home.goals.for; ap += t.away.played; ag += t.away.goals.for; }
  if (hp < 20 || ap < 20) return null;
  const LH = hg / hp, LA = ag / ap;
  const r = (x, y) => (x.played >= 3 ? x.goals[y] / x.played : null);
  const hGF = r(H.home, "for"), hGA = r(H.home, "against"), aGF = r(A.away, "for"), aGA = r(A.away, "against");
  if ([hGF, hGA, aGF, aGA].some(v => v === null)) return null;
  return { lh: hGF * aGA / LH, la: aGF * hGA / LA };
}
function poissonProbs(lh, la) {
  const f = n => { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };
  const p = (l, k) => Math.exp(-l) * Math.pow(l, k) / f(k);
  let pH = 0, pD = 0, pA = 0, pO = 0;
  for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) {
    const x = p(lh, i) * p(la, j);
    if (i > j) pH += x; else if (i === j) pD += x; else pA += x;
    if (i + j > 2) pO += x;
  }
  const T = pH + pD + pA;
  return { pH: pH / T, pD: pD / T, pA: pA / T, pO, pU: 1 - pO };
}
async function teamStats(teamId, n) {
  const fx = await af(`/fixtures?team=${teamId}&last=${n}`, 12 * 3600e3);
  const a = { fouls: [], cards: [], corners: [] };
  for (const f of fx) {
    const st = await af(`/fixtures/statistics?fixture=${f.fixture.id}&team=${teamId}`, 7 * 86400e3);
    const s = st[0] && st[0].statistics;
    if (!s) continue;
    const g = t => { const x = s.find(y => y.type === t); return x && x.value != null ? Number(x.value) : null; };
    const fo = g("Fouls"), yc = g("Yellow Cards"), rc = g("Red Cards"), co = g("Corner Kicks");
    if (fo != null) a.fouls.push(fo);
    if (yc != null) a.cards.push(yc + (rc || 0));
    if (co != null) a.corners.push(co);
  }
  const m = v => v.length ? { avg: v.reduce((x, y) => x + y, 0) / v.length, n: v.length } : null;
  return { fouls: m(a.fouls), cards: m(a.cards), corners: m(a.corners) };
}
async function foulsAvg(teamId, n) { return (await teamStats(teamId, n)).fouls; }

/* ---------- The Odds API ---------- */
function fmtDate(iso) {
  return new Date(iso).toLocaleString("es", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: TZ });
}
function sportLabel(sp) {
  return sp.startsWith("soccer") ? "Fútbol" : sp.startsWith("basketball") ? "Baloncesto" : sp.startsWith("tennis") ? "Tenis" : "Deporte";
}
function consensus(ev, isSoccer, isBasket) {
  const mode = arr => { const c = {}; let best = null; for (const v of arr) { c[v] = (c[v] || 0) + 1; if (best === null || c[v] > c[best]) best = v; } return best; };
  const lines = {};
  if (isBasket) {
    const pts = { totals: [], spreads: [] };
    for (const bk of ev.bookmakers || []) for (const m of bk.markets || []) {
      if (m.key === "totals") { const o = (m.outcomes || []).find(x => x.name === "Over"); if (o && o.point != null) pts.totals.push(o.point); }
      if (m.key === "spreads") { const o = (m.outcomes || []).find(x => x.name === ev.home_team); if (o && o.point != null) pts.spreads.push(o.point); }
    }
    lines.totals = mode(pts.totals);
    lines.spreads = mode(pts.spreads);
  }
  const groups = {};
  for (const bk of ev.bookmakers || []) {
    for (const m of bk.markets || []) {
      if (m.key !== "h2h" && m.key !== "totals" && m.key !== "spreads") continue;
      let outs = m.outcomes || [];
      if (m.key === "totals") {
        if (!isSoccer && !isBasket) continue;
        outs = outs.filter(o => o.point === (isBasket ? lines.totals : 2.5));
        if (outs.length !== 2) continue;
      }
      if (m.key === "spreads") {
        if (!isBasket) continue;
        const h = outs.find(o => o.name === ev.home_team);
        if (!h || h.point !== lines.spreads || outs.length !== 2) continue;
      }
      if (outs.length < 2) continue;
      const sum = outs.reduce((s, o) => s + 1 / o.price, 0);
      const g = groups[m.key] || (groups[m.key] = {});
      for (const o of outs) {
        const x = g[o.name] || (g[o.name] = { ps: [], best: 0, book: "", bk: {}, pt: o.point });
        x.ps.push(1 / o.price / sum);
        x.bk[bk.title] = o.price;
        if (o.price > x.best) { x.best = o.price; x.book = bk.title; }
      }
    }
  }
  const label = (k, n, pt) => k === "h2h" ? (n === "Draw" ? "Empate" : "Gana " + n)
    : k === "totals" ? (isBasket ? `${n === "Over" ? "Más" : "Menos"} de ${pt} puntos` : (n === "Over" ? "Más de 2.5 goles" : "Menos de 2.5 goles"))
    : `${n} ${pt > 0 ? "+" : ""}${pt}`;
  const out = [];
  for (const k of ["h2h", "totals", "spreads"]) {
    for (const [n, x] of Object.entries(groups[k] || {})) {
      if (x.ps.length < MIN_BOOKS) continue;
      out.push([label(k, n, x.pt) + " · " + x.book, x.ps.reduce((a, b) => a + b, 0) / x.ps.length, x.best, x.ps.length, k, n, x.bk]);
    }
  }
  return out;
}

async function load() {
  if (cache.data && Date.now() - cache.t < TTL) return cache.data;
  const events = [];
  let remaining = null, usedModel = false;
  const limit = Date.now() + DAYS * 86400000;
  for (const sp of SPORTS) {
    const isSoccer = sp.startsWith("soccer");
    const isBasket = sp.startsWith("basketball");
    const url = `https://api.the-odds-api.com/v4/sports/${sp}/odds/?apiKey=${KEY}&regions=${REGIONS}&markets=${isSoccer ? "h2h,totals" : isBasket ? BASKET_MARKETS : "h2h"}&oddsFormat=decimal`;
    const r = await fetch(url);
    if (!r.ok) { console.error("Odds API", sp, r.status); continue; }
    remaining = r.headers.get("x-requests-remaining") || remaining;
    let tbl = null;
    if (isSoccer) tbl = await table(sp).catch(e => { console.error(e.message); return null; });
    for (const ev of await r.json()) {
      const t = new Date(ev.commence_time).getTime();
      if (t < Date.now() || t > limit) continue;
      const mk = consensus(ev, isSoccer, isBasket);
      if (!mk.length) continue;
      let note = null;
      const s = tbl && stats(tbl, ev.home_team, ev.away_team);
      if (s) {
        const m = poissonProbs(s.lh, s.la);
        for (const x of mk) {
          const n = x[5];
          const pm = n === ev.home_team ? m.pH : n === ev.away_team ? m.pA : n === "Draw" ? m.pD : n === "Over" ? m.pO : m.pU;
          x[1] = W * pm + (1 - W) * x[1];
        }
        usedModel = true;
        note = `Goles esperados por estadísticas: ${s.lh.toFixed(2)} - ${s.la.toFixed(2)}. Probabilidad = ${Math.round(W * 100)}% modelo de goles + ${Math.round((1 - W) * 100)}% consenso de casas. Cuota = la mejor disponible.`;
      }
      events.push({ s: sportLabel(sp), l: ev.sport_title, h: ev.home_team, a: ev.away_team, t: fmtDate(ev.commence_time), ts: ev.commence_time, mk, note, xg: s ? [s.lh, s.la] : null });
    }
  }
  events.sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const books = [...new Set(events.flatMap(e => e.mk.flatMap(x => Object.keys(x[6] || {}))))].sort();
  cache = { t: Date.now(), data: { events, books, remaining, usedModel, updated: new Date().toISOString() } };
  return cache.data;
}

app.get("/api/events", async (req, res) => {
  if (!KEY) return res.status(500).json({ error: "Falta la variable ODDS_API_KEY" });
  try { res.json(await load()); }
  catch (e) { console.error(e); res.status(502).json({ error: "No se pudo consultar la API de cuotas" }); }
});

function erf(x) { const sg = x < 0 ? -1 : 1; x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); return sg * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)); }
const cdf = z => 0.5 * (1 + erf(z / Math.SQRT2));
const TARGET = parseFloat(process.env.FOULS_TARGET) || 0.70;
const FOULS_MATCHES = parseInt(process.env.FOULS_MATCHES) || 4;
function pickLine(mu, target, vr = 1.3) {
  const sd = Math.sqrt(mu * vr);
  let best = null;
  for (let L = 0.5; L <= 60.5; L += 1) {
    const p = 1 - cdf((Math.floor(L) + 0.5 - mu) / sd);
    if (p >= target) best = { L, p };
  }
  return best;
}
const ODDS_MK = ["goals", "winner", "nba", "nbatotal", "nbaspread"];
const MK = {
  fouls: { label: "faltas", key: "fouls", vr: 1.3 },
  cards: { label: "tarjetas", key: "cards", vr: 1.2 },
  corners: { label: "córneres", key: "corners", vr: 1.2 }
};
app.get(["/api/pick", "/api/foulspick"], async (req, res) => {
  const market = ODDS_MK.includes(req.query.market) ? req.query.market : (MK[req.query.market] ? req.query.market : "fouls");
  if (!KEY || (!ODDS_MK.includes(market) && !AFKEY)) return res.status(500).json({ error: ODDS_MK.includes(market) ? "Falta ODDS_API_KEY en Render" : "Faltan las claves ODDS_API_KEY o API_FOOTBALL_KEY en Render" });
  try {
    const data = await load();
    const half = req.query.period === "half" && !!MK[market];
    const k = half ? 0.46 : 1;
    const name = String(req.query.name || "amigo").slice(0, 30);
    const limit = Date.now() + 36 * 3600e3;
    const sport = market.startsWith("nba") ? "Baloncesto" : "Fútbol";
    const soccer = data.events.filter(e => e.s === sport && new Date(e.ts).getTime() < limit);
    if (!soccer.length) return res.json({ none: market.startsWith("nba") ? "No hay partidos de baloncesto en las próximas 36 horas." : "No hay partidos de fútbol en las próximas 36 horas." });
    const LBL = { goals: "goles", winner: "ganador del partido", nba: "ganador del partido en la NBA", nbatotal: "total de puntos en la NBA", nbaspread: "hándicap en la NBA" };
    const label = LBL[market] || MK[market].label;
    const head = `🤖 ${name}, me pediste una cuota baja con respaldo estadístico, específicamente en el mercado de ${label}. Después de analizar los encuentros de hoy, esta es mi mejor selección:`;
    let body;
    if (!MK[market]) {
      let best = null;
      for (const e of soccer) for (const x of e.mk) {
        const want = market === "goals" || market === "nbatotal" ? "totals" : market === "nbaspread" ? "spreads" : "h2h";
        if (x[4] !== want || x[0].startsWith("Empate")) continue;
        const score = (market === "nbatotal" || market === "nbaspread") ? x[1] * x[2] : x[1];
        if (!best || score > best.score) best = { e, label: x[0].split(" · ")[0], book: x[0].split(" · ")[1], p: x[1], o: x[2], score };
      }
      if (!best) return res.json({ none: "No encontré cuotas de ese mercado con suficientes casas." });
      const ev = best.p * best.o - 1;
      const xg = best.e.xg ? best.e.xg[0] + best.e.xg[1] : null;
      body = `🏆 ${best.e.l}\n${market.startsWith("nba") ? "🏀" : "⚽"} ${best.e.h} vs. ${best.e.a}\n🎯 ${best.label}.\n📊 Cuota: ${best.o.toFixed(2)} (${best.book})\n⏰ ${best.e.t}\n\n` + (market === "goals" && xg ? `Mi proyección estadística es de ${xg.toFixed(1)} goles en el partido.\n` : "") + `Probabilidad estimada: ${(best.p * 100).toFixed(0)}%. ` + (ev > 0.03 ? `✅ Tiene valor (EV +${(ev * 100).toFixed(1)}%).` : `Sin valor claro a esa cuota (EV ${(ev * 100).toFixed(1)}%).`) + `\n\n⚠️ La cuota es la mejor entre varias casas. Verifica la de tu casa.`;
    } else {
      const cfg = MK[market];
      const find = n => { for (const t of tables.values()) { const f = findTeam(t, n); if (f) return f; } return null; };
      const picks = [];
      for (const e of soccer.slice(0, FOULS_MATCHES)) {
        const H = find(e.h), A = find(e.a);
        if (!H || !A) continue;
        const sh = (await teamStats(H.team.id, 5))[cfg.key], sa = (await teamStats(A.team.id, 5))[cfg.key];
        if (!sh || !sa || sh.n < 3 || sa.n < 3) continue;
        const mu = (sh.avg + sa.avg) * k;
        const sel = pickLine(mu, TARGET, cfg.vr);
        if (sel) picks.push({ e, mu, L: sel.L, p: sel.p });
      }
      if (!picks.length) return res.json({ none: `No pude proyectar ${cfg.label} con datos suficientes para los partidos de hoy.` });
      picks.sort((a, b) => b.p - a.p);
      const { e, mu, L, p } = picks[0];
      body = `🏆 ${e.l}\n⚽ ${e.h} vs. ${e.a}\n🎯 Más de ${L} ${cfg.label} ${half ? "en el primer tiempo" : "en el partido"}.\n📊 Cuota mínima para valor: ${(1.03 / p).toFixed(2)} (justa: ${(1 / p).toFixed(2)})\n⏰ ${e.t}\n\nMi proyección estadística es de ${mu.toFixed(1)} ${cfg.label} ${half ? "antes del descanso" : "en el partido"}.\n\n⚠️ Verifica la línea y la cuota en tu casa. Si paga menos que la cuota mínima, no hay valor.`;
    }
    res.json({ message: head + "\n\n" + body });
  } catch (err) { console.error(err); res.status(502).json({ error: err.message }); }
});

app.get("/api/fouls", async (req, res) => {
  if (!AFKEY) return res.status(500).json({ error: "Falta API_FOOTBALL_KEY" });
  try {
    if (!tables.size && KEY) await load();
    const find = n => { for (const t of tables.values()) { const f = findTeam(t, n || ""); if (f) return f; } return null; };
    const H = find(req.query.home), A = find(req.query.away);
    if (!H || !A) return res.status(404).json({ error: "No encontré uno de los equipos en las ligas cargadas" });
    const n = Math.min(parseInt(req.query.n) || 5, 10);
    const [fh, fa] = [await foulsAvg(H.team.id, n), await foulsAvg(A.team.id, n)];
    res.json({ home: { name: H.team.name, ...fh }, away: { name: A.team.name, ...fa } });
  } catch (e) { console.error(e); res.status(502).json({ error: e.message }); }
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log("Value Analyzer en puerto " + PORT));
}
module.exports = { pickLine, consensus, norm, findTeam, stats, poissonProbs };
