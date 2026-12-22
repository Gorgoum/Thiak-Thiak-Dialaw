// Restaurants partenaires (ex. : Resto OUMY DJIAMIL).
//  - /api/restaurant/…        : le restaurant se connecte (téléphone + PIN), voit ses commandes, signale « plats prêts »
//  - /api/admin/restaurants/… : l'admin crée et gère les comptes restaurant
const express = require('express');
const bcrypt = require('bcryptjs');
const { query } = require('../db');
const { normaliserTel, exiger, a } = require('../auth');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { SELECT_COURSE, diffuserMaj, lireCourse, notifierNouvelleCourse } = require('../courses-service');
const push = require('../push');

const SECRET = process.env.JWT_SECRET || 'dev-secret-a-changer';
const texte = (v, max) => String(v ?? '').trim().slice(0, max);
const ACTIFS = "('en_attente', 'attente_paiement', 'acceptee', 'recuperee')";
const DELAI_VALIDATION_MIN = 10; // sans réponse du gérant : commande annulée
/** Empreinte de la clé de liaison d'un site de restaurant (seule l'empreinte est gardée en base). */
const hacherCle = (cle) => crypto.createHash('sha256').update(String(cle)).digest('hex');

/** Ce que voit le restaurant d'une commande : les plats et le livreur, pas le téléphone ni l'adresse du client. */
const vueCommande = (c) => ({
  id: c.id, statut: c.statut, description: c.description, montant_achat: c.montant_achat,
  cree_le: c.cree_le, acceptee_le: c.acceptee_le, arrive_le: c.arrive_le, recuperee_le: c.recuperee_le, livree_le: c.livree_le, annulee_le: c.annulee_le,
  plats_prets_le: c.plats_prets_le, commission_resto: c.commission_resto || 0,
  paiement: c.paiement, paye_en_ligne: c.paiement !== 'especes' && c.paiement_statut === 'paye',
  resto_valide_le: c.resto_valide_le || null, resto_refuse_le: c.resto_refuse_le || null, resto_motif: c.resto_motif || null, client_prenom: String(c.client_nom || '').split(/\s+/)[0],
  livreur_nom: c.livreur_nom || null, livreur_tel: c.livreur_tel || null, livreur_vehicule: c.livreur_vehicule || null,
});

// ---------------------------------------------------------------- espace restaurant
const restaurant = express.Router();
const echecs = new Map();

restaurant.post('/connexion', a(async (req, res) => {
  const tel = normaliserTel((req.body || {}).telephone);
  if (!tel) return res.status(400).json({ erreur: 'Numéro invalide' });
  const e = echecs.get(tel);
  if (e && e.n >= 5 && Date.now() - e.depuis < 15 * 60000) return res.status(429).json({ erreur: 'Trop d\'essais. Réessayez dans 15 minutes.' });
  const r = (await query('SELECT * FROM restaurants WHERE telephone = $1', [tel])).rows[0];
  if (!r || !(await bcrypt.compare(String((req.body || {}).pin || ''), r.pin_hash))) {
    const courant = e && Date.now() - e.depuis < 15 * 60000 ? e : { n: 0, depuis: Date.now() };
    courant.n += 1;
    echecs.set(tel, courant);
    return res.status(400).json({ erreur: 'Numéro ou PIN incorrect' });
  }
  if (!r.actif) return res.status(403).json({ erreur: 'Ce compte restaurant est désactivé. Contactez Yobalema.' });
  echecs.delete(tel);
  res.json({ token: jwt.sign({ id: r.id, role: 'restaurant', nom: r.nom }, SECRET, { expiresIn: '30d' }), restaurant: { id: r.id, nom: r.nom, code: r.code } });
}));

// le restaurant est reconnu par son jeton (téléphone + PIN) ou par la clé de liaison de son site (serveur à serveur)
restaurant.use(a(async (req, res, next) => {
  const cle = req.headers['x-cle-restaurant'];
  if (!cle) return exiger('restaurant')(req, res, next);
  const r = (await query('SELECT id, nom FROM restaurants WHERE cle_hash = $1 AND actif', [hacherCle(cle)])).rows[0];
  if (!r) return res.status(401).json({ erreur: 'Clé de liaison invalide' });
  req.user = { id: r.id, role: 'restaurant', nom: r.nom };
  next();
}));

restaurant.get('/moi', a(async (req, res) => {
  const r = (await query('SELECT id, nom, code, actif FROM restaurants WHERE id = $1', [req.user.id])).rows[0];
  if (!r || !r.actif) return res.status(401).json({ erreur: 'Compte introuvable ou désactivé' });
  res.json(r);
}));

// Commandes en cours, puis celles des dernières 24 h
restaurant.get('/commandes', a(async (req, res) => {
  await expirerCommandes(req.app.get('io'));
  const r = await query(
    `${SELECT_COURSE} WHERE c.restaurant_id = $1 AND (c.statut IN ${ACTIFS} OR c.cree_le > now() - interval '24 hours') ORDER BY c.cree_le DESC LIMIT 50`,
    [req.user.id]
  );
  res.json(r.rows.map(vueCommande));
}));

// Le gérant valide : la commande part aux livreurs proches du restaurant
restaurant.post('/commandes/:id/valider', a(async (req, res) => {
  const r = await query(
    `UPDATE courses SET resto_valide_le = now()
     WHERE id = $1 AND restaurant_id = $2 AND statut = 'en_attente' AND resto_valide_le IS NULL AND resto_refuse_le IS NULL RETURNING id`,
    [req.params.id, req.user.id]
  );
  if (!r.rows.length) return res.status(409).json({ erreur: 'Commande déjà validée, refusée ou annulée' });
  const io = req.app.get('io');
  const course = await lireCourse(r.rows[0].id);
  notifierNouvelleCourse(io, course).catch((e) => console.error('Notification :', e.message));
  await diffuserMaj(io, course.id, { message: `${req.user.nom} a validé votre commande. Nous cherchons un livreur.`, notifierDest: false });
  res.json({ ok: true });
}));

// Le gérant refuse (plat manquant, trop de monde…) : la commande est annulée et le client prévenu
restaurant.post('/commandes/:id/refuser', a(async (req, res) => {
  const motif = texte((req.body || {}).motif, 160) || null;
  const r = await query(
    `UPDATE courses SET statut = 'annulee', annulee_le = now(), resto_refuse_le = now(), resto_motif = $3
     WHERE id = $1 AND restaurant_id = $2 AND statut = 'en_attente' AND livreur_id IS NULL AND resto_refuse_le IS NULL RETURNING id`,
    [req.params.id, req.user.id, motif]
  );
  if (!r.rows.length) return res.status(409).json({ erreur: 'Commande déjà prise par un livreur, refusée ou annulée' });
  await diffuserMaj(req.app.get('io'), r.rows[0].id, { message: `Désolé, ${req.user.nom} ne peut pas préparer votre commande${motif ? ` (${motif})` : ''}. Elle est annulée.`, notifierDest: false });
  res.json({ ok: true });
}));

restaurant.post('/commandes/:id/prets', a(async (req, res) => {
  const r = await query(
    `UPDATE courses SET plats_prets_le = now()
     WHERE id = $1 AND restaurant_id = $2 AND statut IN ('en_attente', 'acceptee') AND resto_valide_le IS NOT NULL AND plats_prets_le IS NULL RETURNING id, livreur_id`,
    [req.params.id, req.user.id]
  );
  if (!r.rows.length) return res.status(409).json({ erreur: 'Validez d\'abord la commande (ou elle est déjà prête, partie ou annulée)' });
  const io = req.app.get('io');
  await diffuserMaj(io, r.rows[0].id, { notifierClient: false, notifierDest: false });
  io.to('livreurs').emit('courses:changement');
  if (r.rows[0].livreur_id) {
    push.envoyer([r.rows[0].livreur_id], { titre: 'Plats prêts', corps: `${req.user.nom} : vous pouvez venir chercher la commande.` }).catch(() => {});
  }
  res.json({ ok: true });
}));


/** Commandes de restaurant sans réponse du gérant depuis 10 min : annulées, le client est prévenu. */
async function expirerCommandes(io) {
  const r = await query(
    `UPDATE courses SET statut = 'annulee', annulee_le = now(), resto_refuse_le = now(), resto_motif = 'le restaurant n''a pas répondu à temps'
     WHERE restaurant_id IS NOT NULL AND statut = 'en_attente' AND resto_valide_le IS NULL AND resto_refuse_le IS NULL
       AND livreur_id IS NULL AND cree_le < now() - interval '${DELAI_VALIDATION_MIN} minutes' RETURNING id`
  );
  for (const x of r.rows) {
    await diffuserMaj(io, x.id, { message: 'Désolé, le restaurant n\'a pas répondu à temps : votre commande est annulée.', notifierDest: false }).catch(() => {});
  }
}

/** Commandes d'un restaurant sur un mois (« 2026-11 ») : la liste et le bilan (ventes et commission des commandes livrées). */
function bilanCommandes(lignes) {
  const livrees = lignes.filter((c) => c.statut === 'livree');
  return {
    nb: lignes.length,
    livrees: livrees.length,
    annulees: lignes.filter((c) => c.statut === 'annulee').length,
    ventes: livrees.reduce((s, c) => s + (Number(c.montant_achat) || 0), 0),
    commission: livrees.reduce((s, c) => s + (Number(c.commission_resto) || 0), 0),
  };
}
function bornesMois(mois) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(mois || ''));
  const debut = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)) : new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const fin = new Date(Date.UTC(debut.getUTCFullYear(), debut.getUTCMonth() + 1, 1));
  return [debut.toISOString(), fin.toISOString()];
}

// ---------------------------------------------------------------- gestion par l'admin
const gestion = express.Router();
gestion.use(exiger('admin'));

function lireRestaurant(b, creation) {
  const lat = Number(b.lat);
  const lng = Number(b.lng);
  const r = {
    nom: texte(b.nom, 80), adresse: texte(b.adresse, 160) || null, actif: b.actif !== false,
    code: texte(b.code, 40).toLowerCase(), telephone: normaliserTel(b.telephone), lat, lng,
    site: texte(b.site, 200) || null,
    commission_pct: Math.max(0, Math.min(50, Math.round(Number(b.commission_pct ?? 10)) || 0)),
    versement_tel: b.versement_tel ? normaliserTel(b.versement_tel) : null,
    versement_fournisseur: b.versement_fournisseur === 'orange_money' ? 'orange_money' : 'wave',
  };
  if (r.site && !/^https:\/\/[^\s]+$/.test(r.site)) return { erreur: 'Adresse du site invalide (https://…)' };
  if (b.versement_tel && !r.versement_tel) return { erreur: 'Numéro de versement invalide (ex : 77 123 45 67)' };
  if (r.nom.length < 2) return { erreur: 'Indiquez le nom du restaurant' };
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { erreur: 'Position du restaurant invalide' };
  if (creation) {
    if (!/^[a-z0-9-]{3,40}$/.test(r.code)) return { erreur: 'Code : 3 à 40 lettres minuscules, chiffres ou tirets (ex : oumy-djiamil)' };
    if (!r.telephone) return { erreur: 'Numéro invalide (ex : 77 123 45 67)' };
  }
  if ((creation || b.pin) && !/^\d{4}$/.test(String(b.pin || ''))) return { erreur: 'Le PIN doit contenir 4 chiffres' };
  return r;
}

gestion.get('/', a(async (req, res) => {
  const r = await query('SELECT id, code, nom, telephone, lat, lng, adresse, actif, site, commission_pct, versement_tel, versement_fournisseur, cree_le FROM restaurants ORDER BY nom');
  const nb = new Map((await query('SELECT restaurant_id, COUNT(*) AS n FROM courses WHERE restaurant_id IS NOT NULL GROUP BY restaurant_id')).rows.map((x) => [x.restaurant_id, Number(x.n)]));
  res.json(r.rows.map((x) => ({ ...x, nb_commandes: nb.get(x.id) || 0 })));
}));
// Clé de liaison du site du restaurant : montrée une seule fois, seule son empreinte est gardée
gestion.post('/:id/cle', a(async (req, res) => {
  const cle = 'yrk_' + crypto.randomBytes(24).toString('hex');
  const r = await query('UPDATE restaurants SET cle_hash = $2 WHERE id = $1 RETURNING id', [req.params.id, hacherCle(cle)]);
  if (!r.rows.length) return res.status(404).json({ erreur: 'Restaurant introuvable' });
  res.json({ cle });
}));

gestion.get('/:id/commandes', a(async (req, res) => {
  const [du, au] = bornesMois(req.query.mois);
  const r = await query(`${SELECT_COURSE} WHERE c.restaurant_id = $1 AND c.cree_le >= $2 AND c.cree_le < $3 ORDER BY c.cree_le DESC`, [req.params.id, du, au]);
  res.json({ lignes: r.rows, bilan: bilanCommandes(r.rows) });
}));

gestion.post('/', a(async (req, res) => {
  const r = lireRestaurant(req.body || {}, true);
  if (r.erreur) return res.status(400).json(r);
  if ((await query('SELECT 1 FROM restaurants WHERE code = $1 OR telephone = $2', [r.code, r.telephone])).rows.length) {
    return res.status(409).json({ erreur: 'Ce code ou ce numéro est déjà utilisé par un restaurant' });
  }
  const ins = await query(
    'INSERT INTO restaurants (code, nom, telephone, pin_hash, lat, lng, adresse, actif, site, commission_pct) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id',
    [r.code, r.nom, r.telephone, await bcrypt.hash(String(req.body.pin), 10), r.lat, r.lng, r.adresse, r.actif, r.site, r.commission_pct]
  );
  res.status(201).json({ id: ins.rows[0].id });
}));
gestion.put('/:id', a(async (req, res) => {
  const r = lireRestaurant(req.body || {}, false);
  if (r.erreur) return res.status(400).json(r);
  await query('UPDATE restaurants SET nom = $2, adresse = $3, lat = $4, lng = $5, actif = $6, site = $7, commission_pct = $8, versement_tel = $9, versement_fournisseur = $10 WHERE id = $1', [req.params.id, r.nom, r.adresse, r.lat, r.lng, r.actif, r.site, r.commission_pct, r.versement_tel, r.versement_fournisseur]);
  if (req.body.pin) await query('UPDATE restaurants SET pin_hash = $2 WHERE id = $1', [req.params.id, await bcrypt.hash(String(req.body.pin), 10)]);
  // nouveau numéro de connexion (unique entre restaurants)
  if (req.body.telephone) {
    if (!r.telephone) return res.status(400).json({ erreur: 'Numéro invalide (ex : 77 123 45 67)' });
    if ((await query('SELECT 1 FROM restaurants WHERE telephone = $1 AND id <> $2', [r.telephone, req.params.id])).rows.length) return res.status(409).json({ erreur: 'Ce numéro est déjà utilisé par un autre restaurant' });
    await query('UPDATE restaurants SET telephone = $2 WHERE id = $1', [req.params.id, r.telephone]);
  }
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- liste publique (tuile « Food » de l'accueil)
const publics = express.Router();
publics.get('/', a(async (req, res) => {
  const r = await query('SELECT code, nom, adresse, site, lat, lng FROM restaurants WHERE actif AND site IS NOT NULL ORDER BY nom');
  res.json(r.rows);
}));

module.exports = { restaurant, gestion, publics, vueCommande, expirerCommandes, hacherCle };
