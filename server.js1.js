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
async function foulsAvg(teamId, n) {
  const fx = await af(`/fixtures?team=${teamId}&last=${n}`, 12 * 3600e3);
  const v = [];
  for (const f of fx) {
    const st = await af(`/fixtures/statistics?fixture=${f.fixture.id}&team=${teamId}`, 7 * 86400e3);
    const x = st[0] && st[0].statistics.find(s => s.type === "Fouls");
    if (x && x.value != null) v.push(Number(x.value));
  }
  return v.length ? { avg: v.reduce((a, b) => a + b, 0) / v.length, n: v.length } : null;
}

/* ---------- The Odds API ---------- */
function fmtDate(iso) {
  return new Date(iso).toLocaleString("es", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: TZ });
}
function sportLabel(sp) {
  return sp.startsWith("soccer") ? "Fútbol" : sp.startsWith("basketball") ? "Baloncesto" : sp.startsWith("tennis") ? "Tenis" : "Deporte";
}
function consensus(ev, isSoccer) {
  const groups = {};
  for (const bk of ev.bookmakers || []) {
    for (const m of bk.markets || []) {
      if (m.key !== "h2h" && m.key !== "totals") continue;
      let outs = m.outcomes || [];
      if (m.key === "totals") {
        outs = outs.filter(o => o.point === 2.5);
        if (!isSoccer || outs.length !== 2) continue;
      }
      if (outs.length < 2) continue;
      const sum = outs.reduce((s, o) => s + 1 / o.price, 0);
      const g = groups[m.key] || (groups[m.key] = {});
      for (const o of outs) {
        const x = g[o.name] || (g[o.name] = { ps: [], best: 0, book: "", bk: {} });
        x.ps.push(1 / o.price / sum);
        x.bk[bk.title] = o.price;
        if (o.price > x.best) { x.best = o.price; x.book = bk.title; }
      }
    }
  }
  const label = (k, n) => k === "h2h" ? (n === "Draw" ? "Empate" : "Gana " + n) : (n === "Over" ? "Más de 2.5 goles" : "Menos de 2.5 goles");
  const out = [];
  for (const k of ["h2h", "totals"]) {
    for (const [n, x] of Object.entries(groups[k] || {})) {
      if (x.ps.length < MIN_BOOKS) continue;
      out.push([label(k, n) + " · " + x.book, x.ps.reduce((a, b) => a + b, 0) / x.ps.length, x.best, x.ps.length, k, n, x.bk]);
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
    const url = `https://api.the-odds-api.com/v4/sports/${sp}/odds/?apiKey=${KEY}&regions=${REGIONS}&markets=${isSoccer ? "h2h,totals" : "h2h"}&oddsFormat=decimal`;
    const r = await fetch(url);
    if (!r.ok) { console.error("Odds API", sp, r.status); continue; }
    remaining = r.headers.get("x-requests-remaining") || remaining;
    let tbl = null;
    if (isSoccer) tbl = await table(sp).catch(e => { console.error(e.message); return null; });
    for (const ev of await r.json()) {
      const t = new Date(ev.commence_time).getTime();
      if (t < Date.now() || t > limit) continue;
      const mk = consensus(ev, isSoccer);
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
      events.push({ s: sportLabel(sp), l: ev.sport_title, h: ev.home_team, a: ev.away_team, t: fmtDate(ev.commence_time), ts: ev.commence_time, mk, note });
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
module.exports = { consensus, norm, findTeam, stats, poissonProbs };
