// L'Atelier : les joueurs versent une goutte d'encre par jour sur un projet (verser = voter) et proposent des idees.
//   GET  /atelier        -> { projets: [{ id, titre, texte, prix, etat, gouttes }] }
//   POST /atelier/vote   { projet } -> { gouttes }   (400 projet inconnu ou ferme, 409 jauge pleine, 429 deja verse aujourd'hui)
//   POST /api/ideas      { text }   -> 'merci'       (1500 caracteres, un envoi par 10 s et par adresse)
//   GET  /atelier/idees  -> les idees recues (en-tete x-admin-key ; sans ADMIN_KEY sur le serveur : 404)
// Les projets et leur prix sont ecrits par nous dans atelier_projets.json : c'est la moderation. Aucune adresse n'est stockee.
import fs from 'node:fs';
import crypto from 'node:crypto';

const JOUR = 86400e3;
const lireProjets = () => JSON.parse(fs.readFileSync(new URL('./atelier_projets.json', import.meta.url), 'utf8'));

export function createAtelier(stock, opts = {}) {
  const projets = opts.projets ?? lireProjets();
  const now = opts.now ?? Date.now;
  const parJour = opts.parJour ?? 3; // gouttes par adresse et par jour : une famille partage souvent la meme adresse
  const adminKey = () => opts.adminKey ?? process.env.ADMIN_KEY ?? '';
  // shortcut: le compte du jour vit en memoire et repart a zero au redemarrage, a durcir (comptes) avant d'y lier de l'argent.
  const verses = new Map(); // adresse -> { jour, n }
  const idees = new Map(); // adresse -> date du dernier envoi
  const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
  const json = (res, code, o) => { res.writeHead(code, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  const fin = (res, code, txt = '') => { res.writeHead(code, { ...cors, 'content-type': 'text/plain; charset=utf-8' }); res.end(txt); };

  // shortcut: recompte toutes les gouttes a chaque lecture, a remplacer par un compteur si les votes depassent ~100 000.
  function jauges() {
    const n = {};
    for (const v of stock.list('vote')) n[v.projet] = (n[v.projet] || 0) + 1;
    return n;
  }
  function lire(req, max, suite) {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > max) req.destroy(); });
    req.on('end', () => { let m = null; try { m = JSON.parse(body); } catch { /* json invalide */ } suite(m && typeof m === 'object' ? m : {}); });
  }
  function voter(req, res, ip) {
    lire(req, 500, (m) => {
      const p = projets.find((x) => x.id === m.projet);
      if (!p || p.etat !== 'ouvert') return fin(res, 400, 'projet ferme');
      if ((jauges()[p.id] || 0) >= p.prix) return fin(res, 409, 'jauge pleine');
      const jour = Math.floor(now() / JOUR);
      const v = verses.get(ip);
      const n = v && v.jour === jour ? v.n : 0;
      if (n >= parJour) return fin(res, 429, 'deja verse');
      if (verses.size > 20000) verses.clear();
      verses.set(ip, { jour, n: n + 1 });
      stock.add('vote', { projet: p.id });
      json(res, 200, { gouttes: jauges()[p.id] || 0 });
    });
  }
  function idee(req, res, ip) {
    const t = now();
    if (t - (idees.get(ip) || 0) < 10000) return fin(res, 429, 'trop vite');
    if (idees.size > 5000) idees.clear();
    idees.set(ip, t);
    lire(req, 4000, (m) => {
      const text = String(m.text || '').slice(0, 1500);
      if (!text.trim()) return fin(res, 400, 'vide');
      stock.add('idee', { text });
      const hook = opts.webhook ?? process.env.IDEAS_WEBHOOK;
      if (hook) fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'Idee InkRise : ' + text }) }).catch(() => {});
      fin(res, 200, 'merci');
    });
  }
  function autorise(req) {
    const a = crypto.createHash('sha256').update(String(req.headers['x-admin-key'] || '')).digest();
    return crypto.timingSafeEqual(a, crypto.createHash('sha256').update(adminKey()).digest());
  }
  // Renvoie true si la requete etait pour l'Atelier.
  function handle(req, res, url, ip = '') {
    const p = url.pathname;
    if (p !== '/api/ideas' && p !== '/atelier' && !p.startsWith('/atelier/')) return false;
    if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type' }); res.end(); return true; }
    if (p === '/atelier' && req.method === 'GET') { const n = jauges(); json(res, 200, { projets: projets.map((x) => ({ ...x, gouttes: n[x.id] || 0 })) }); }
    else if (p === '/atelier/vote' && req.method === 'POST') voter(req, res, ip);
    else if (p === '/api/ideas' && req.method === 'POST') idee(req, res, ip);
    else if (p === '/atelier/idees' && req.method === 'GET') {
      if (!adminKey()) fin(res, 404, 'desactive');
      else if (!autorise(req)) fin(res, 403, 'cle invalide');
      else json(res, 200, stock.list('idee'));
    } else fin(res, 405);
    return true;
  }
  return { handle };
}
