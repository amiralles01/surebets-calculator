// Collects UEFA's official match stats (team + player shots, shots on target, fouls, corners, cards…) for
// Champions League, Europa League and Conference League matches, so the app can compare them with ESPN (Opta).
// UEFA's API doesn't allow browser requests from other sites (no CORS), so this runs in GitHub Actions and
// writes JSON that the app reads from raw.githubusercontent.com.
// Usage: node tools/uefa-stats.mjs <outDir>
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.argv[2] || 'data';
const COMPS = { 1: 'UEFA Champions League', 14: 'UEFA Europa League', 2019: 'UEFA Conference League' };
const DAYS_BACK = 3;          // matches looked up: from this many days ago to today
const KEEP_DAYS = 30;         // matches kept in the index
const REFRESH_HOURS = 72;     // a finished match is asked again until this long after kick-off (UEFA revises stats)
const UA = { 'user-agent': 'Mozilla/5.0 (bankroll stats collector)', accept: 'application/json' };

const iso = d => d.toISOString().slice(0, 10);
async function get(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (r.ok) return await r.json();
      console.log('HTTP', r.status, url);
      if (r.status === 404) return null;
    } catch (e) { console.log('ERR', e.message, url); }
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return null;
}
const num = v => { const n = +v; return isNaN(n) ? 0 : n; };
const statMap = list => Object.fromEntries((list || []).map(s => [s.name, num(s.value)]));
const TEAM_KEYS = { attempts: 'shots', attempts_on_target: 'sot', attempts_off_target: 'off', attempts_blocked: 'blocked',
  fouls_committed: 'fouls', corners: 'corners', yellow_cards: 'yellow', red_cards: 'red', offsides: 'offsides' };
const PLAYER_KEYS = { attempts: 'shots', attempts_on_target: 'sot', attempts_off_target: 'off', attempts_blocked: 'blocked',
  fouls_committed: 'fouls', fouls_suffered: 'fouled', yellow_cards: 'yellow', red_cards: 'red', minutes_played_official: 'min' };
const pick = (m, keys) => { const o = {}; for (const [k, v] of Object.entries(keys)) if (m[k] != null) o[v] = m[k]; return o; };

function readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dflt; } }

async function matchFile(m) {
  const id = m.id;
  const [ts, ps, lu] = await Promise.all([
    get(`https://matchstats.uefa.com/v1/team-statistics/${id}`),
    get(`https://matchstats.uefa.com/v1/player-statistics/${id}`),
    get(`https://match.uefa.com/v5/matches/${id}/lineups`)]);
  if (!ts || !ts.length) return null;
  const who = {};
  for (const side of ['homeTeam', 'awayTeam']) {
    const T = lu && lu[side]; if (!T) continue;
    for (const p of [...(T.field || []), ...(T.bench || [])]) {
      const P = p.player || {};
      who[P.id] = { name: P.internationalName || P.clubShirtName || '', short: P.clubShirtName || '', team: P.clubId || (T.team && T.team.id) || '' };
    }
  }
  const teams = {};
  for (const t of ts) teams[t.teamId] = pick(statMap(t.statistics), TEAM_KEYS);
  const players = (ps || []).map(p => {
    const s = pick(statMap(p.statistics), PLAYER_KEYS), w = who[p.playerId] || {};
    return { id: p.playerId, name: w.name || '', short: w.short || '', team: p.teamId || w.team || '', ...s };
  }).filter(p => p.name);
  return {
    id, comp: COMPS[m.competition && m.competition.id] || (m.competition && m.competition.metaData && m.competition.metaData.name) || '',
    kick: m.kickOffTime && m.kickOffTime.dateTime, status: m.status,
    home: { id: m.homeTeam.id, name: m.homeTeam.internationalName, short: m.homeTeam.teamCode || '' },
    away: { id: m.awayTeam.id, name: m.awayTeam.internationalName, short: m.awayTeam.teamCode || '' },
    score: m.score && m.score.regular ? [m.score.regular.home, m.score.regular.away] : null,
    teams, players, at: new Date().toISOString(), src: 'UEFA (matchstats.uefa.com)'
  };
}

async function main() {
  const dir = path.join(OUT, 'uefa'); fs.mkdirSync(path.join(dir, 'm'), { recursive: true });
  const idxFile = path.join(dir, 'index.json');
  const idx = readJson(idxFile, { matches: [] });
  const byId = new Map(idx.matches.map(x => [String(x.id), x]));
  const now = Date.now(), from = iso(new Date(now - DAYS_BACK * 864e5)), to = iso(new Date(now));
  let changed = 0;
  for (const cid of Object.keys(COMPS)) {
    const list = await get(`https://match.uefa.com/v5/matches?fromDate=${from}&toDate=${to}&competitionId=${cid}&limit=100&offset=0&order=ASC`);
    if (!Array.isArray(list)) { console.log('no list for', cid); continue; }
    for (const m of list) {
      const id = String(m.id), kick = Date.parse(m.kickOffTime && m.kickOffTime.dateTime);
      if (!['FINISHED', 'LIVE'].includes(m.status)) continue;
      const old = byId.get(id);
      if (old && old.status === 'FINISHED' && old.final) continue;
      const f = await matchFile(m);
      if (!f) continue;
      const file = path.join(dir, 'm', id + '.json');
      const prev = readJson(file, null);
      const same = prev && JSON.stringify({ ...prev, at: 0 }) === JSON.stringify({ ...f, at: 0 });
      if (!same) { fs.writeFileSync(file, JSON.stringify(f)); changed++; }
      byId.set(id, { id, comp: f.comp, kick: f.kick, status: m.status, home: f.home.name, away: f.away.name,
        final: m.status === 'FINISHED' && now - kick > REFRESH_HOURS * 3600e3 ? 1 : 0 });
      console.log(same ? 'same' : 'saved', id, f.home.name, '-', f.away.name, m.status);
    }
  }
  const keep = [...byId.values()].filter(x => now - Date.parse(x.kick) < KEEP_DAYS * 864e5).sort((a, b) => Date.parse(b.kick) - Date.parse(a.kick));
  for (const x of byId.values()) if (!keep.includes(x)) { try { fs.unlinkSync(path.join(dir, 'm', x.id + '.json')); changed++; } catch (e) {} }
  const nextIdx = { updated: new Date().toISOString(), matches: keep };
  if (JSON.stringify(keep) !== JSON.stringify(idx.matches)) changed++;
  fs.writeFileSync(idxFile, JSON.stringify(nextIdx));
  console.log('changed', changed);
}
main().catch(e => { console.error(e); process.exit(1); });
