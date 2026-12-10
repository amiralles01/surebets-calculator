// Claims, 24 h: reads your Bankroll bets from Firestore (service-account key in the FIREBASE_KEY secret), runs the
// app's own Claims check in a headless browser (the same code as the Claims button) and sends each NEW claim to
// Telegram (TELEGRAM_TOKEN secret) with its ready-made email. Read-only on your bets: the only thing it writes is
// its own doc users/<you>/app/claims-bot (the Telegram chat, the claims already posted with their email, and the ones
// mailed from the Telegram button by tools/claims-send.mjs — the app reads 'mailed' to log them as sent).
// Nothing about your bets is printed: this repository's Actions logs are public.
// Usage: node tools/claims-check.mjs <path to index.html>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import admin from 'firebase-admin';
import { chromium } from 'playwright';

const KEY = process.env.FIREBASE_KEY, TOKEN = process.env.TELEGRAM_TOKEN, APP = path.resolve(process.argv[2] || 'index.html');
if (!KEY || !TOKEN) { console.log('FIREBASE_KEY or TELEGRAM_TOKEN not set: skipping'); process.exit(0); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(KEY)) });
const db = admin.firestore();
const tg = async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({})); if (!j.ok) console.log('telegram', method, 'failed:', j.error_code || r.status); return j;
};
const iso = d => d.toISOString().slice(0, 10);
const part = d => 'arc-' + d.slice(0, 7) + (+d.slice(8, 10) <= 15 ? '-1' : '-2');

async function userData(ref) {
  const main = (await ref.collection('app').doc('data').get()).data();
  if (!main) return null;
  const D = { ...main };
  // settled bets older than 3 days live in half-month archive docs: the ones of the last 12 days are enough
  const want = new Set([0, 6, 12].map(n => part(iso(new Date(Date.now() - n * 864e5)))));
  for (const k of want) {
    if (!(main.arc && main.arc[k])) continue;
    const p = (await ref.collection('app').doc(k).get()).data(); if (!p) continue;
    for (const c of ['bets', 'normals']) {
      const have = new Map((D[c] || []).map((x, i) => [String(x.id), i]));
      for (const x of p[c] || []) { const i = have.get(String(x.id)); if (i != null) D[c][i] = x; else (D[c] = D[c] || []).push(x); }
    }
  }
  return D;
}

function serve(file) {
  const html = fs.readFileSync(file);
  return new Promise(res => { const s = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(html); }).listen(0, '127.0.0.1', () => res(s)); });
}

const ESPN = {};
async function claimsOf(browser, port, D) {
  const ctx = await browser.newContext(); const pg = await ctx.newPage();
  await pg.route(/gstatic\.com|googleapis\.com|firebaseio|google-analytics|googletagmanager/, r => r.abort());
  // ESPN refuses the browser's cross-origin calls from GitHub's servers: fetch them from Node and hand them to the page
  await pg.route(/site\.api\.espn\.com/, async r => {
    try {
      const res = await fetch(r.request().url(), { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', accept: 'application/json' } });
      ESPN[res.status] = (ESPN[res.status] || 0) + 1;
      await r.fulfill({ status: res.status, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: Buffer.from(await res.arrayBuffer()) });
    } catch (e) { ESPN.err = (ESPN.err || 0) + 1; await r.abort(); }
  });
  await pg.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'domcontentloaded' });
  await pg.waitForFunction(() => typeof clScan === 'function', null, { timeout: 30000 });
  const out = await pg.evaluate(async d => {
    Object.assign(D, d); try { ensureShape(); } catch (e) {}
    for (let i = 0; i < 120 && clBusy; i++) await new Promise(r => setTimeout(r, 500));
    const net = {}, of = window.fetch; let finds = 0, hits = 0;
    window.fetch = async (u, o) => { const h = new URL(String(u), location.href).host; try { const r = await of(u, o); net[h + ' ' + r.status] = (net[h + ' ' + r.status] || 0) + 1; return r; } catch (e) { net[h + ' ERR'] = (net[h + ' ERR'] || 0) + 1; throw e; } };
    const cf = clUefaFind; clUefaFind = (...a) => { finds++; const r = cf(...a); if (r) hits++; return r; };
    clLast = 0; await clScan(false); window.fetch = of; clUefaFind = cf;
    const all = clList.length, hid = clList.filter(L => L.no || L.sent).length, legs = clLegs().length;
    return { done: clList.filter(L => L.no || L.sent).map(L => L.key), diag: { finds, hits, net }, legs, all, hid, err: clErr, list: clList.filter(L => !L.no && !L.sent).map(L => { const S = clSrc(L), m = clEmail(L);
      return { key: L.key, house: L.house, ev: L.ev, pick: L.pickTxt, comp: L.c.u.comp, gain: L.gain, won: L.o[L.fav] === 'win',
        hs: S[L.hs].l, hv: L.v[L.hs], fs: S[L.fav].l, fv: L.v[L.fav], diffs: L.diffs.map(x => `${x.name}: ${S[L.fav].l} ${x[L.fav]} · ${S[L.hs].l} ${x[L.hs]}`), subject: m.subject, body: m.body, mail: clMailOf(L.house), bk: bkKey(L.house) }; }) };
  }, D);
  await ctx.close();
  return out;
}

async function main() {
  const users = await db.collection('users').listDocuments();
  const server = await serve(APP), port = server.address().port;
  const browser = await chromium.launch();
  try {
    for (const ref of users) {
      const D = await userData(ref); if (!D) continue;
      const botRef = ref.collection('app').doc('claims-bot');
      const bot = (await botRef.get()).data() || {};
      // the Telegram chat: the channel / chat where "claims" was written to the bot
      // the Telegram chat is found by tools/claims-send.mjs (every 5 min) when "claims" is written to the bot
      if (!bot.chat) { console.log('no Telegram chat yet: write "claims" to the bot'); continue; }
      const mailed = bot.mailed || {};
      const r = await claimsOf(browser, port, D);
      const sent = bot.sent || {}, fresh = r.list.filter(x => !mailed[x.key] && (!sent[x.key] || typeof sent[x.key] !== 'object'));
      console.log(JSON.stringify({ ...r.diag, espnNode: ESPN })); console.log(`bets ${D.bets?.length || 0}/${D.normals?.length || 0}, stats legs ${r.legs}, found ${r.all} (${r.hid} sent/dismissed in the app) → claims: ${r.list.length} open, ${fresh.length} new${r.err ? ' (data error: ' + r.err.slice(0, 80) + ')' : ''}`);
      for (const x of fresh) {
        const head = `🧾 RECLAMACIÓN · ${x.house}\n${x.ev} (${x.comp})\n${x.pick}\n\n${x.hs}: ${x.hv} → perdida\n${x.fs}: ${x.fv} → ${x.won ? 'ganada' : 'nula'}\nTe pueden pagar: +${x.gain.toFixed(2).replace('.', ',')} €` +
          (x.diffs.length ? `\n\n${x.diffs.join('\n')}` : '') + `\n\nPara: ${x.mail || '(pon el correo de ' + x.house + ' en Claims)'}\nAsunto: ${x.subject}`;
        const a = await tg('sendMessage', { chat_id: bot.chat, text: head.slice(0, 4000) });
        const b = await tg('sendMessage', { chat_id: bot.chat, text: x.body.slice(0, 4000),
          reply_markup: { inline_keyboard: [[{ text: '📧 Enviar a ' + x.house, callback_data: 'send|' + x.key }, { text: '🙈 Descartar', callback_data: 'hide|' + x.key }]] } });
        if (a.ok && b.ok) sent[x.key] = { at: new Date().toISOString(), m: [a.result.message_id, b.result.message_id],
          house: x.house, bk: x.bk, to: x.mail || '', subject: x.subject, body: x.body, ev: x.ev, pick: x.pick, gain: x.gain, src: `${x.hs} ${x.hv} · ${x.fs} ${x.fv}` };
      }
      // marked sent or hidden in the app: take its messages out of Telegram (bots can delete their own for 48 h)
      let gone = 0;
      for (const k of r.done) {
        const e = sent[k]; if (!e || typeof e !== 'object' || !e.m || e.del || mailed[k] || e.gone) continue;
        for (const id of e.m) await tg('deleteMessage', { chat_id: bot.chat, message_id: id });
        e.del = new Date().toISOString(); gone++;
      }
      if (gone) console.log(`removed ${gone} done claim(s) from Telegram`);
      // forget claims of bets that left the 10-day window
      const open = new Set(r.list.map(x => x.key));
      for (const k of Object.keys(sent)) if (!open.has(k) && Date.now() - Date.parse(typeof sent[k] === 'object' ? sent[k].at : sent[k]) > 15 * 864e5) delete sent[k];
      // only these fields: claims-send.mjs writes 'mailed' / 'hidden' / 'offset' at the same time
      await botRef.set({ sent, checkedAt: new Date().toISOString() }, { mergeFields: ['sent', 'checkedAt'] });
    }
  } finally { await browser.close(); server.close(); }
}
main().catch(e => { console.error('claims check failed:', e.message); process.exit(1); });
