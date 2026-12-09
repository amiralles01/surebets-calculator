// Collects each league's OFFICIAL website stats (Premier League, LaLiga, Serie A, Bundesliga, Ligue 1) for the
// matches of the last days, in the same shape as tools/uefa-stats.mjs, so the app's Claims check can compare them
// with ESPN (Opta). Each league is independent: one failing doesn't stop the others.
// Usage: node tools/league-stats.mjs <outDir>
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.argv[2] || 'data';
const DAYS_BACK = 4, KEEP_DAYS = 30, REFRESH_HOURS = 72;
const H = { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36', 'accept-language': 'es-ES,es;q=0.9,en;q=0.8' };
const now = Date.now(), FROM = now - DAYS_BACK * 864e5;
const inWindow = t => { const k = Date.parse(t); return k >= FROM && k <= now; };
const n = v => { const x = +v; return isNaN(x) ? undefined : x; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, kind = 'json', headers = {}) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { ...H, accept: kind === 'json' ? 'application/json' : 'text/html', ...headers } });
      if (r.ok) return kind === 'json' ? await r.json() : await r.text();
      console.log('HTTP', r.status, url);
      if (r.status === 404 || r.status === 403) return null;
    } catch (e) { console.log('ERR', e.message, url); }
    await sleep(1500 * (i + 1));
  }
  return null;
}
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// ── Premier League (premierleague.com, Opta) ──
const PL = 'https://sdp-prem-prod.premier-league-prod.pulselive.com/api/';
async function premier() {
  const cfg = await get('https://resources.premierleague.com/premierleague25/config/current-gameweek.json');
  let cur = 0; JSON.stringify(cfg || {}).replace(/"(?:matchweek|gameweek|currentGameweek|current)"\s*:\s*"?(\d{1,2})/i, (m, d) => { cur = +d; return m; });
  const season = new Date(now).getUTCMonth() >= 6 ? new Date(now).getUTCFullYear() : new Date(now).getUTCFullYear() - 1;
  const weeks = cur ? [cur - 1, cur] : Array.from({ length: 38 }, (_, i) => i + 1);
  const out = [];
  for (const w of weeks.filter(w => w >= 1 && w <= 38)) {
    const j = await get(`${PL}v1/competitions/8/seasons/${season}/matchweeks/${w}/matches?_limit=20`);
    for (const m of (j && j.data) || []) {
      const kick = m.kickoff ? m.kickoff.replace(' ', 'T') + 'Z' : null;
      if (!kick || !inWindow(kick) || !/FullTime/i.test(m.period || '')) continue;
      out.push({ id: 'pl' + m.matchId, kick, done: true, home: { id: String(m.homeTeam.id), name: m.homeTeam.name }, away: { id: String(m.awayTeam.id), name: m.awayTeam.name },
        url: `https://www.premierleague.com/en/match/${m.matchId}/stats`,
        load: async () => {
          const s = await get(`${PL}v3/matches/${m.matchId}/stats`); if (!Array.isArray(s) || !s.length) return null;
          const teams = {};
          for (const t of s) { const x = t.stats || {}; const id = t.teamId ? String(t.teamId) : (t.side === 'Home' ? String(m.homeTeam.id) : String(m.awayTeam.id));
            teams[id] = clean({ shots: n(x.totalScoringAtt), sot: n(x.ontargetScoringAtt), fouls: n(x.fkFoulLost), corners: n(x.wonCorners), yellow: n(x.totalYelCard), red: n(x.totalRedCard), offsides: n(x.totalOffside) }); }
          return { teams, players: [] };
        } });
    }
  }
  return out;
}

// ── LaLiga (laliga.com, data in each page's __NEXT_DATA__) ──
const nextData = h => { const m = h && h.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/); try { return m ? JSON.parse(m[1]).props.pageProps : null; } catch (e) { return null; } };
async function laliga() {
  const out = [];
  const y = new Date(now).getUTCMonth() >= 6 ? new Date(now).getUTCFullYear() : new Date(now).getUTCFullYear() - 1;
  const seasonSlug = `${y}-${String(y + 1).slice(2)}`;
  const base = nextData(await get('https://www.laliga.com/laliga-easports/resultados', 'html'));
  const list = (base && base.gameweekList) || [];
  // gameweeks whose date is within the window (each gameweek's date is its last day)
  const weeks = list.filter(g => { const t = Date.parse(g.date); return t >= FROM - 3 * 864e5 && t <= now + 4 * 864e5; }).map(g => g.week);
  for (const w of weeks) {
    const pp = nextData(await get(`https://www.laliga.com/laliga-easports/resultados/${seasonSlug}/jornada-${w}`, 'html'));
    for (const m of (pp && pp.matches) || []) {
      if (!inWindow(m.date) || !/FullTime/i.test(m.status || '')) continue;
      out.push({ id: 'll' + m.id, kick: m.date, done: true, home: { id: String(m.home_team.id), name: m.home_team.nickname || m.home_team.name }, away: { id: String(m.away_team.id), name: m.away_team.nickname || m.away_team.name },
        url: `https://www.laliga.com/partido/${m.slug}`,
        load: async () => {
          const p = nextData(await get(`https://www.laliga.com/partido/${m.slug}`, 'html')); const d = p && p.data; if (!d || !d.stats) return null;
          const T = x => clean({ shots: n(x.total_scoring_att) ?? 0, sot: n(x.ontarget_scoring_att) ?? 0, fouls: n(x.fk_foul_lost) ?? 0, corners: n(x.won_corners) ?? 0, yellow: n(x.total_yel_card) ?? 0, red: n(x.total_red_card) ?? 0, offsides: n(x.total_offside) ?? 0 }); // Opta leaves out the zeros
          const teams = { [String(m.home_team.id)]: T(d.stats.home || {}), [String(m.away_team.id)]: T(d.stats.away || {}) };
          // the official commentary (Spanish): shots, fouls and cards with their minute
          const com = (d.comments || []).filter(c => /remate|disparo|gol|falta|tarjeta|córner|corner/i.test(c.content || '')).map(c => ({ min: c.time, t: c.content }));
          return { teams, players: [], com };
        } });
    }
  }
  return out;
}

// ── Serie A (legaseriea.it) ──
async function seriea() {
  const out = [];
  const st = await get('https://api-sdp.legaseriea.it/v1/serie-a/football/seasons?locale=it-IT');
  let sid = null;
  const ss = (st && (st.seasons || st.data || st)) || [];
  if (Array.isArray(ss)) { const s = ss.find(x => /serie-a::Football_Season/.test(x.seasonId || '') && (x.isCurrent || x.current)) || ss.filter(x => x.seasonId).slice(-1)[0]; sid = s && s.seasonId; }
  if (!sid) sid = 'serie-a::Football_Season::ed7fdc2a3e7b408b942ec177b7b956b5'; // 2026/27
  const S = `https://api-sdp.legaseriea.it/v1/serie-a/football/seasons/${encodeURIComponent(sid)}/`;
  const j = await get(S + 'matches?locale=it-IT');
  for (const m of (j && j.matches) || []) {
    if (!inWindow(m.matchDateUtc) || m.status !== 'FINISHED') continue;
    const mid = encodeURIComponent(m.matchId), short = m.matchId.split('::').pop();
    out.push({ id: 'sa' + short, kick: m.matchDateUtc, done: true, home: { id: m.home.teamId, name: m.home.mediaName || m.home.shortName || m.home.officialName }, away: { id: m.away.teamId, name: m.away.mediaName || m.away.shortName || m.away.officialName },
      url: `https://www.legaseriea.it/serie-a/match/${short}`,
      load: async () => {
        const ts = await get(S + `match/${mid}/teamstats?locale=it-IT`); if (!ts || !ts.stats) return null;
        const v = (id, side) => { const s = ts.stats.find(x => x.statsId === id); return s ? n(side === 'h' ? s.statsValueHome : s.statsValueAway) : undefined; };
        const T = side => clean({ shots: v('shots', side), sot: v('shots-on-goal', side), fouls: v('fouls', side), corners: v('corners', side), yellow: v('yellow-cards', side), red: v('red-cards', side), offsides: v('offsides', side) });
        const ps = await get(S + `match/${mid}/playerstats?locale=it-IT`);
        const players = ((ps && ps.players) || []).map(p => { const g = id => { const s = (p.stats || []).find(x => x.statsId === id); return s ? n(s.statsValue) : undefined; };
          return clean({ name: [p.player.mediaFirstName, p.player.mediaLastName].filter(Boolean).join(' ') || p.player.shortName, short: p.player.shortName || p.player.displayName, team: p.team && p.team.teamId,
            shots: g('shots'), sot: g('shots-on-goal'), fouls: g('fouls') ?? g('fouls-committed'), yellow: g('yellow-cards') }); }).filter(p => p.name);
        return { teams: { [m.home.teamId]: T('h'), [m.away.teamId]: T('a') }, players };
      } });
  }
  return out;
}

// ── Bundesliga (bundesliga.com, DFL's own data, in each page's ng-state) ──
const ngState = h => { const m = h && h.match(/<script id="ng-state" type="application\/json">([\s\S]*?)<\/script>/); try { return m ? JSON.parse(m[1]) : null; } catch (e) { return null; } };
async function bundesliga() {
  const out = [];
  const y = new Date(now).getUTCMonth() >= 6 ? new Date(now).getUTCFullYear() : new Date(now).getUTCFullYear() - 1, season = `${y}-${y + 1}`;
  const first = ngState(await get('https://www.bundesliga.com/de/bundesliga/spieltag', 'html'));
  let cur = 0;
  for (const [k, v] of Object.entries(first || {})) if (/matchesmatchday/.test(k)) for (const m of [].concat(v.b || v)) if (m && m.matchday) cur = Math.max(cur, m.matchday);
  for (const md of [cur - 1, cur].filter(x => x >= 1)) {
    const html = await get(`https://www.bundesliga.com/de/bundesliga/spieltag/${season}/${md}`, 'html');
    const st = ngState(html); if (!st) continue;
    const ms = []; for (const [k, v] of Object.entries(st)) if (/matchesmatchday/.test(k)) ms.push(...[].concat(v.b || v));
    const slugs = [...new Set([...(html.matchAll(new RegExp(`/de/bundesliga/spieltag/${season}/${md}/([a-z0-9-]+-vs-[a-z0-9-]+)`, 'g')))].map(x => x[1]))];
    for (const m of ms) {
      if (!m || !inWindow(m.kickOff) || !/FINAL_WHISTLE|POST_MATCH|FULL/i.test(m.matchStatus || '')) continue;
      const hn = m.teams && m.teams.home ? (m.teams.home.nameFull || m.teams.home.name) : '', an = m.teams && m.teams.away ? (m.teams.away.nameFull || m.teams.away.name) : '';
      const slug = (m.slugs && m.slugs.slugLong) || slugs.find(s => { const [a, b] = s.split('-vs-'); return hn && an && a.includes(hn.toLowerCase().split(' ').pop().replace(/[^a-z]/g, '')) && b.includes(an.toLowerCase().split(' ').pop().replace(/[^a-z]/g, '')); });
      if (!slug) { console.log('bundesliga: no page for', m.matchId, hn, an); continue; }
      out.push({ id: 'bl' + m.matchId, kick: m.kickOff, done: true, home: { id: 'home', name: hn || slug.split('-vs-')[0].replace(/-/g, ' ') }, away: { id: 'away', name: an || slug.split('-vs-')[1].replace(/-/g, ' ') },
        url: `https://www.bundesliga.com/de/bundesliga/spieltag/${season}/${md}/${slug}/stats`,
        load: async () => {
          const s = ngState(await get(`https://www.bundesliga.com/de/bundesliga/spieltag/${season}/${md}/${slug}/stats`, 'html')); if (!s) return null;
          const k = Object.keys(s).find(k => k.includes(m.matchId) && /\/stats$/.test(k)); if (!k) return null;
          const S = s[k].b || s[k], v = (o, side) => o ? n(o[side + 'Value']) : undefined;
          const T = side => { const on = v(S.shotsOnTarget, side), off = v(S.shotsOffTarget, side);
            return clean({ shots: on != null && off != null ? on + off : undefined, sot: on, fouls: v(S.fouls, side), corners: v(S.cornerKicks, side), offsides: v(S.offsides, side) }); };
          return { teams: { home: T('home'), away: T('away') }, players: [] };
        } });
    }
  }
  return out;
}

// ── Ligue 1 (ligue1.com, Opta) ──
async function ligue1() {
  const out = [], B = 'https://ma-api.ligue1.fr';
  const y = new Date(now).getUTCMonth() >= 6 ? new Date(now).getUTCFullYear() : new Date(now).getUTCFullYear() - 1;
  const near = await get(`${B}/championship-calendar/1/nearest-game-weeks`);
  const gws = new Set(); JSON.stringify(near || {}).replace(/"(?:gameWeekNumber|gameWeek|number)"\s*:\s*(\d{1,2})/g, (m, d) => { gws.add(+d); gws.add(+d - 1); return m; });
  for (const gw of [...gws].filter(x => x >= 1 && x <= 38)) {
    const j = await get(`${B}/championship-matches/championship/1/game-week/${gw}?season=${y}`);
    const ms = j && (Array.isArray(j.matches) ? j.matches : Object.values(j.matches || {}).flat());
    for (const m of ms || []) {
      const id = m.matchId || m.id; if (!id || !inWindow(m.date) || !/fullTime|ended|finished/i.test(m.period || m.status || '')) continue;
      out.push({ id: 'l1' + String(id).split('_').pop(), kick: m.date, done: true,
        home: { id: m.home && m.home.clubId, name: m.home && m.home.clubIdentity && (m.home.clubIdentity.displayName || m.home.clubIdentity.name) },
        away: { id: m.away && m.away.clubId, name: m.away && m.away.clubIdentity && (m.away.clubIdentity.displayName || m.away.clubIdentity.name) },
        url: `https://ligue1.com/fr/match-sheet/${id}/stats`,
        load: async () => {
          const d = await get(`${B}/championship-match/${id}`); if (!d || !d.home || !d.home.stats) return null;
          const T = x => clean({ shots: n(x.scoringAttempts), sot: n(x.ontargetScoringAttempts), fouls: n(x.fouls), corners: n(x.corners), yellow: x.bookingsData ? n(x.bookingsData.yellow) : undefined, red: x.bookingsData ? n(x.bookingsData.red) : undefined, offsides: n(x.offsides) });
          const players = [];
          for (const side of ['home', 'away']) for (const p of Object.values(d[side].players || {})) {
            if (!p.minutesPlayed) continue; const s = p.stats || {}, I = p.playerIdentity || {};
            players.push(clean({ name: [I.firstName, I.lastName].filter(Boolean).join(' '), short: I.lastName, team: d[side].clubId, shots: n(s.total_scoring_att) || 0, sot: n(s.ontarget_scoring_att) || 0, fouls: n(s.fouls) || 0, yellow: n(s.yellow_card) || 0, min: p.minutesPlayed }));
          }
          return { teams: { [d.home.clubId]: T(d.home.stats), [d.away.clubId]: T(d.away.stats) }, players };
        } });
    }
  }
  return out;
}

const LEAGUES = { premier: ['Premier League', premier], laliga: ['LaLiga', laliga], seriea: ['Serie A', seriea], bundesliga: ['Bundesliga', bundesliga], ligue1: ['Ligue 1', ligue1] };
async function main() {
  for (const [key, [comp, fn]] of Object.entries(LEAGUES)) {
    const dir = path.join(OUT, key); fs.mkdirSync(path.join(dir, 'm'), { recursive: true });
    const idxFile = path.join(dir, 'index.json'), idx = readJson(idxFile, { matches: [] });
    const byId = new Map(idx.matches.map(x => [String(x.id), x]));
    let list = [];
    try { list = await fn(); } catch (e) { console.log(key, 'failed:', e.message); }
    for (const m of list) {
      const old = byId.get(m.id); if (old && old.final) continue;
      let f = null; try { f = await m.load(); } catch (e) { console.log(key, m.id, 'load failed:', e.message); }
      if (!f || !Object.values(f.teams).some(t => t.shots != null || t.corners != null)) { console.log(key, 'no stats yet', m.id, m.home.name, '-', m.away.name); continue; }
      const file = { id: m.id, comp, kick: m.kick, status: 'FINISHED', home: m.home, away: m.away, teams: f.teams, players: f.players || [], com: f.com, url: m.url, src: comp + ' (web oficial)', at: new Date().toISOString() };
      const fp = path.join(dir, 'm', m.id + '.json'), prev = readJson(fp, null);
      if (!prev || JSON.stringify({ ...prev, at: 0 }) !== JSON.stringify({ ...file, at: 0 })) fs.writeFileSync(fp, JSON.stringify(file));
      byId.set(m.id, { id: m.id, comp, kick: m.kick, status: 'FINISHED', home: m.home.name, away: m.away.name, final: now - Date.parse(m.kick) > REFRESH_HOURS * 3600e3 ? 1 : 0 });
      console.log(key, 'saved', m.id, m.home.name, '-', m.away.name, JSON.stringify(f.teams));
    }
    const keep = [...byId.values()].filter(x => now - Date.parse(x.kick) < KEEP_DAYS * 864e5).sort((a, b) => Date.parse(b.kick) - Date.parse(a.kick));
    for (const x of byId.values()) if (!keep.includes(x)) { try { fs.unlinkSync(path.join(dir, 'm', x.id + '.json')); } catch (e) {} }
    fs.writeFileSync(idxFile, JSON.stringify({ updated: new Date().toISOString(), matches: keep }));
    console.log(key, 'found', list.length, 'kept', keep.length);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
