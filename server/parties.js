// Parties envoyees par le joueur qui a allume « Envoyer mes parties pour ameliorer le jeu » (Options > Son, eteint par defaut) :
// POST /parties { v: 1, build, journal, remarques: [{ image, texte }] }
//   journal   : le journal d'etage tel quel (format `afh_etage_journal 1` de src/etage_journal.rs, rejouable par `--rejeu-etage`) ;
//   remarques : phrases dictees (reconnaissance vocale du navigateur : seul le TEXTE arrive ici, jamais de son) ou ecrites dans la pause,
//               chacune rangee avec le numero d'image de simulation ou elle a commence.
// Lecture (en-tete x-admin-key ou Authorization: Bearer, JAMAIS dans l'URL ; sans ADMIN_KEY : 404) :
//   GET /parties/liste[?since=ms&limit=n]    GET /parties/fichier?id=...   ({ meta, journal })
// Rien de personnel : ni pseudo, ni adresse, ni identifiant d'appareil ; l'IP ne sert qu'a limiter le debit (memoire). Rangement : stockage.js
// (collection `journal`, noms de fichiers generes par le stockage, rotation par nombre, octets et age).
import crypto from 'node:crypto';
import { dropBody } from './overflow.js';

export const MAX_BODY = 512 * 1024;
export const MAX_REMARQUES = 200;
export const MAX_TEXTE = 500;
export const MAX_IMAGE = 60 * 60 * 120; // MAX_IMAGES de src/etage_journal.rs
export const RATE_PER_MIN = 6;
export const RATE_PER_HOUR = 60;

const ENTETE = 'afh_etage_journal 1';
const HEX = '[0-9a-f]{1,8}';
const LIGNE = new RegExp(`^(niveau [A-Za-z0-9_.-]{1,40}|variante \\d{1,10}|graine \\d{1,20}|joueurs [1-8]|corps_v3 [01]|vie ${HEX}`
  + `|e \\d{1,10}( ${HEX}\\.${HEX}\\.${HEX}){1,8}|fin (victoire|defaite|en_cours) \\d{1,10} \\d{1,4} ${HEX} ${HEX} \\d{1,10} \\d{1,10} [0-9,]{1,4000})$`);
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, ' ').trim().slice(0, n);

// Un envoi decode -> { meta, journal } ou null. Strict : toute ligne du journal hors format fait refuser l'envoi entier.
export function cleanPartie(m) {
  if (!m || typeof m !== 'object' || m.v !== 1 || typeof m.journal !== 'string') return null;
  const lignes = m.journal.split('\n').filter((l) => l !== '');
  if (lignes[0] !== ENTETE || lignes.length < 3 || !lignes.slice(1).every((l) => LIGNE.test(l))) return null;
  const val = (k) => (lignes.find((l) => l.startsWith(k + ' ')) || '').slice(k.length + 1);
  if (!val('niveau')) return null;
  const images = lignes.filter((l) => l.startsWith('e ')).reduce((a, l) => a + Number(l.split(' ')[1]), 0);
  if (images > MAX_IMAGE) return null;
  if (m.remarques !== undefined && !Array.isArray(m.remarques)) return null;
  const remarques = [];
  for (const r of (m.remarques || []).slice(0, MAX_REMARQUES)) {
    const image = Number(r && r.image), texte = clean(r && r.texte, MAX_TEXTE);
    if (!Number.isInteger(image) || image < 0 || image > MAX_IMAGE || !texte) return null;
    remarques.push({ image, texte, voix: r.voix === true });
  }
  const fin = val('fin').split(' ');
  const meta = { build: clean(m.build, 48).replace(/[^\w.:+\-]/g, '_'), niveau: val('niveau'), joueurs: Number(val('joueurs') || 1), images, issue: fin[0] || 'coupe', remarques };
  return { meta, journal: lignes.join('\n') + '\n' };
}

export function createParties(stock, opts = {}) {
  const adminKey = () => opts.adminKey ?? process.env.ADMIN_KEY ?? '';
  const perMin = opts.perMin ?? RATE_PER_MIN, perHour = opts.perHour ?? RATE_PER_HOUR;
  const rate = new Map();
  const stats = { posts: 0, rejected: 0, stored: 0 };
  const cors = { 'access-control-allow-origin': '*' };

  function rateOk(ip) {
    const t = Date.now(); const l = (rate.get(ip) || []).filter((x) => t - x < 3600000);
    if (l.length >= perHour || l.filter((x) => t - x < 60000).length >= perMin) { rate.set(ip, l); return false; }
    l.push(t); rate.set(ip, l); if (rate.size > 5000) rate.clear();
    return true;
  }
  function handlePost(req, res, ip = '') {
    if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type' }); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, cors); res.end(); return; }
    stats.posts++;
    if (!rateOk(ip)) { stats.rejected++; res.writeHead(429, cors); res.end('trop vite'); dropBody(req); return; }
    if (Number(req.headers['content-length']) > MAX_BODY) { stats.rejected++; res.writeHead(413, cors); res.end('trop gros'); dropBody(req); return; }
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { if (!res.writableEnded) { stats.rejected++; res.writeHead(413, cors); res.end('trop gros'); } dropBody(req); } else chunks.push(c); });
    req.on('end', () => {
      if (res.writableEnded) return;
      let c = null; try { c = cleanPartie(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { /* json invalide */ }
      const id = c ? stock.add('journal', c.meta, { blob: Buffer.from(c.journal), ext: 'txt' }) : '';
      if (!id) { stats.rejected++; res.writeHead(400, cors); res.end(); return; }
      stats.stored++;
      res.writeHead(201, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
    });
  }
  // En-tete seulement : jamais dans l'URL (elle finirait dans les journaux).
  function authed(req) {
    const k = adminKey();
    if (!k) return false;
    const got = String(req.headers['x-admin-key'] || (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1] || '');
    return crypto.timingSafeEqual(crypto.createHash('sha256').update(got).digest(), crypto.createHash('sha256').update(k).digest());
  }
  const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  async function handleGet(req, res, url) {
    if (!adminKey()) { res.writeHead(404); res.end('desactive'); return; }
    if (!authed(req)) { res.writeHead(403); res.end('cle invalide'); return; }
    const q = url.searchParams;
    try {
      if (url.pathname === '/parties/liste') {
        const rows = stock.list('journal', { since: Number(q.get('since')) || 0, limit: Math.min(1000, Number(q.get('limit')) || 200) });
        return json(res, 200, { n: rows.length, rows });
      }
      if (url.pathname === '/parties/fichier') {
        const id = q.get('id') || '';
        const meta = stock.get('journal', id);
        const b = meta && (await stock.blob('journal', id));
        if (!b) { res.writeHead(404); res.end(); return; }
        return json(res, 200, { meta, journal: b.toString('utf8') });
      }
    } catch { /* jamais d'exception vers le relais */ }
    res.writeHead(404); res.end();
  }
  return { handlePost, handleGet, stats };
}
