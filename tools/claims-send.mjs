// Claims, Telegram buttons (runs every 5 min): reads the bot's updates and
//  · "claims" written to the bot → that chat gets the claims (saved in users/<you>/app/claims-bot.chat)
//  · 📧 Enviar → sends that claim's email from your Gmail (GMAIL_USER + GMAIL_APP_PASSWORD secrets), once only
//  · 🙈 Descartar → the claim is hidden
// Each claim is mailed at most once: claims-bot.mailed[key] is written before anything else happens, and a claim
// already marked sent in the app is never mailed. The app reads 'mailed' / 'hidden' and logs them under Sent claims.
// Nothing about your bets is printed: this repository's Actions logs are public.
import admin from 'firebase-admin';
import nodemailer from 'nodemailer';

const KEY = process.env.FIREBASE_KEY, TOKEN = process.env.TELEGRAM_TOKEN;
// two Gmail accounts: each claim leaves from the one you're registered with at that bookmaker
// (CLAIM_FROM1 = bookmakers on the 1st account, GMAIL_*, default "bet365"; the rest use the 2nd, GMAIL2_*)
const acct = n => { const u = (process.env['GMAIL' + n + '_USER'] || '').trim(), p = (process.env['GMAIL' + n + '_APP_PASSWORD'] || '').replace(/\s+/g, '');
  return u && p ? { user: u, t: nodemailer.createTransport(process.env.CLAIMS_TEST_MAIL ? { jsonTransport: true } : { service: 'gmail', auth: { user: u, pass: p } }) } : null; };
const ACC = { 1: acct(''), 2: acct('2') };
const FROM1 = new Set((process.env.CLAIM_FROM1 || 'bet365').toLowerCase().split(/[\s,;]+/).filter(Boolean));
const isOne = bk => FROM1.has(String(bk || '').toLowerCase());
const mailerOf = bk => isOne(bk) ? ACC[1] : ACC[2];
if (!KEY || !TOKEN) { console.log('FIREBASE_KEY or TELEGRAM_TOKEN not set: skipping'); process.exit(0); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(KEY)) });
const db = admin.firestore(), FP = admin.firestore.FieldPath;
const tg = async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({})); if (!j.ok && method !== 'answerCallbackQuery') console.log('telegram', method, 'failed:', j.error_code || r.status); return j;
};
const say = (chat, text) => tg('sendMessage', { chat_id: chat, text });

// support addresses you gave (same as CL_MAIL_DEFAULT in index.html); one typed in Claims wins
const MAIL_DEFAULT = {bet365:'support-lat@customerservices365.com',winamax:'soporte@winamax.es',paf:'clientes@paf.es',speedybet:'clientes@speedybet.es'};
// the claim key is in the app's item lists: 'sb:<id>:l<n>' / 'nm:<id>' / 'nm:<id>:s<n>'
function appMarked(D, key, field) {
  const [kind, id] = key.split(':');
  const list = kind === 'sb' ? D.bets : D.normals;
  const it = (list || []).find(x => String(x.id) === id);
  return !!(it && (it[field] || []).includes(key));
}

async function main() {
  const state = db.collection('bot').doc('claims-telegram');
  const offset = ((await state.get()).data() || {}).offset || 0;
  const u = await tg('getUpdates', { offset, timeout: 0, allowed_updates: ['message', 'channel_post', 'callback_query'] });
  const ups = u.result || [];
  if (!ups.length) { console.log('no Telegram updates'); return; }
  const users = await db.collection('users').listDocuments();
  const bots = [];
  for (const ref of users) { const botRef = ref.collection('app').doc('claims-bot'); bots.push({ ref, botRef, bot: (await botRef.get()).data() || {} }); }
  let n = { chat: 0, mailed: 0, hidden: 0, skipped: 0 };
  for (const up of ups) {
    const msg = up.channel_post || up.message;
    if (msg && /^\s*\/?claims\b/i.test(msg.text || '')) {
      for (const b of bots) if (!b.bot.chat) { b.bot.chat = msg.chat.id; await b.botRef.set({ chat: msg.chat.id }, { merge: true }); n.chat++; }
      await say(msg.chat.id, '✅ Reclamaciones conectado. Aquí te llegará cada apuesta que se pueda reclamar (se revisa cada 30 min). Pulsa 📧 Enviar para mandar el correo.');
      continue;
    }
    const cq = up.callback_query; if (!cq || !cq.message) continue;
    const [act, key] = String(cq.data || '').split('|'), chat = cq.message.chat.id;
    const b = bots.find(x => x.bot.chat === chat && x.bot.sent && typeof x.bot.sent[key] === 'object');
    if (!b) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Esta reclamación ya no está' }); n.skipped++; continue; }
    const c = b.bot.sent[key], mailed = b.bot.mailed || {}, hidden = b.bot.hidden || {};
    const gone = async () => { for (const id of c.m || []) await tg('deleteMessage', { chat_id: chat, message_id: id }); };
    if (mailed[key]) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Ya se envió' }); await gone(); n.skipped++; continue; }
    if (act === 'hide') {
      hidden[key] = new Date().toISOString(); b.bot.hidden = hidden;
      await b.botRef.update(new FP('hidden', key), hidden[key]);
      await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Descartada' }); await gone(); n.hidden++; continue;
    }
    if (act !== 'send') continue;
    const D = (await b.ref.collection('app').doc('data').get()).data() || {};
    if (appMarked(D, key, 'clSent')) { await say(chat, `ℹ️ ${c.house} · ${c.ev}: ya la marcaste como enviada en la app, no la mando otra vez.`); await gone(); n.skipped++; continue; }
    const to = ((D.claimMail || {})[c.bk] || c.to || MAIL_DEFAULT[c.bk] || '').trim();
    const ac = mailerOf(c.bk);
    if (!ac) { await say(chat, `⚠️ Falta configurar el Gmail ${isOne(c.bk) ? 'de Bet365 (GMAIL_USER y GMAIL_APP_PASSWORD)' : 'del resto de casas (GMAIL2_USER y GMAIL2_APP_PASSWORD)'} en GitHub. No se ha enviado nada.`); continue; }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { await say(chat, `⚠️ Falta el correo de soporte de ${c.house}: ponlo en Bankroll → Claims (campo "To") y vuelve a pulsar 📧 Enviar.`); continue; }
    // written first: if anything below fails, it is never sent twice
    const rec = { at: new Date().toISOString(), to, from: ac === ACC[2] ? 2 : 1 };
    await b.botRef.update(new FP('mailed', key), rec); mailed[key] = rec; b.bot.mailed = mailed;
    try {
      await ac.t.sendMail({ from: ac.user, to, bcc: ac.user, replyTo: ac.user, subject: c.subject, text: c.body });
      await gone();
      await say(chat, `✅ Enviada a ${c.house} (${to})\n${c.ev} · ${c.pick}\nTe llega una copia a tu Gmail.`);
      n.mailed++;
    } catch (e) {
      await b.botRef.update(new FP('mailed', key), admin.firestore.FieldValue.delete());
      await say(chat, `❌ No se pudo enviar a ${c.house}: ${String(e.message || e).slice(0, 150)}. Vuelve a pulsar 📧 Enviar.`);
      console.log('mail failed');
    }
  }
  await state.set({ offset: ups[ups.length - 1].update_id + 1 }, { merge: true });
  console.log(`updates ${ups.length}: chats ${n.chat}, mailed ${n.mailed}, hidden ${n.hidden}, skipped ${n.skipped}`);
}
main().catch(e => { console.error('claims send failed:', e.message); process.exit(1); });
