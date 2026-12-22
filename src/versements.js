// Versements et remboursements avec l'API Nangu Pay.
//
//  - Versement à un livreur : sa part (solde positif) lui est envoyée par le téléphone de caisse de Nangu
//    (#144# Orange Money ou #2171# Wave). Quand l'opérateur confirme, le règlement s'inscrit tout seul.
//  - Versement à un restaurant : une commande de plats payée en ligne est livrée → Nangu verse au restaurant
//    le prix des plats moins la commission de Yobalema. Le livreur n'avance plus l'argent des plats.
//  - Remboursement : l'admin le demande, Nangu le crée (« à faire dans Wave Business »), puis prévient
//    quand il est fait : la course passe toute seule en « remboursée » et le client est prévenu.
//
// Nangu ne détient jamais l'argent : il pilote le téléphone de caisse et suit les confirmations.
const { query } = require('./db');
const nangu = require('./nangu');
const { diffuserMaj } = require('./courses-service');

const fcfa = (n) => Number(n || 0).toLocaleString('fr-FR') + ' FCFA';
const erreur = (status, message) => Object.assign(new Error(message), { status });
const FOURNISSEURS = ['wave', 'orange_money'];
const EN_COURS = ['pending', 'processing', 'requires_review'];

/** Texte lisible d'une erreur Nangu (droits manquants, compte absent…). */
function raison(e) {
  if (e.code === 'insufficient_permissions') return 'La clé Nangu n\'a pas le droit de faire des versements (clé « avec versements » à créer dans la console Nangu).';
  if (e.code === 'no_orange_account' || e.code === 'no_wave_account') return 'Le téléphone de caisse Nangu n\'a pas de compte pour cet opérateur.';
  return e.message || 'Erreur Nangu';
}

// ------------------------------------------------------------------ versements

/** Verse à un livreur ce que la plateforme lui doit (son solde positif). */
async function verserLivreur(livreurId, { fournisseur, adminId }) {
  const argent = require('./argent');
  const l = (await query(`SELECT id, nom, telephone FROM utilisateurs WHERE id = $1 AND role = 'livreur'`, [livreurId])).rows[0];
  if (!l) throw erreur(404, 'Livreur introuvable');
  if (!FOURNISSEURS.includes(fournisseur)) throw erreur(400, 'Choisissez Wave ou Orange Money');
  const enCours = (await query(`SELECT id FROM versements WHERE livreur_id = $1 AND statut IN ('pending', 'processing', 'requires_review')`, [livreurId])).rows[0];
  if (enCours) throw erreur(409, 'Un versement à ce livreur est déjà en cours');
  const s = await argent.solde(livreurId);
  if (s <= 0) throw erreur(400, 'La plateforme ne doit rien à ce livreur');
  if (!nangu.actif()) throw erreur(400, 'Paiement en ligne non configuré (clé Nangu absente)');
  const reference = `YOB-LIV-${livreurId}-${Date.now().toString(36)}`;
  try {
    const p = await nangu.creerVersement({
      amount: s, reference, provider: fournisseur,
      recipient: { phone: l.telephone, name: l.nom },
      description: `Yobalema : part du livreur ${l.nom}`,
      metadata: { livreur_id: String(livreurId) },
    });
    const v = (await query(
      `INSERT INTO versements (nangu_id, type, livreur_id, telephone, fournisseur, montant, frais, statut, reference, admin_id)
       VALUES ($1, 'livreur', $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [p.id, livreurId, l.telephone, fournisseur, p.amount || s, p.fee ?? null, p.status || 'pending', reference, adminId || null]
    )).rows[0];
    return v;
  } catch (e) {
    if (e.status) throw e;
    throw erreur(e.statutHttp === 403 ? 403 : 502, raison(e));
  }
}

/** Commande de plats payée en ligne et livrée : Nangu verse au restaurant le prix des plats moins la commission. */
async function verserRestaurant(courseId) {
  const c = (await query(
    `SELECT c.id, c.statut, c.paiement, c.paiement_statut, c.nangu_id, c.montant_achat, c.commission_resto, c.restaurant_id,
            r.nom AS resto_nom, r.telephone AS resto_tel, r.versement_tel, r.versement_fournisseur
     FROM courses c JOIN restaurants r ON r.id = c.restaurant_id WHERE c.id = $1`, [courseId]
  )).rows[0];
  if (!c || c.statut !== 'livree' || c.paiement === 'especes' || c.paiement_statut !== 'paye') return null;
  if ((await query(`SELECT id FROM versements WHERE course_id = $1 AND statut <> 'failed' AND statut <> 'canceled' AND statut <> 'erreur'`, [courseId])).rows.length) return null;
  const montant = Math.max(0, (Number(c.montant_achat) || 0) - (Number(c.commission_resto) || 0));
  if (!montant) return null;
  const telephone = c.versement_tel || c.resto_tel;
  const fournisseur = FOURNISSEURS.includes(c.versement_fournisseur) ? c.versement_fournisseur : 'wave';
  const reference = `YOB-RESTO-${courseId}`;
  // un essai raté (erreur, échec, annulé) garde la référence : un nouvel essai prend un suffixe
  const essais = Number((await query('SELECT COUNT(*) AS n FROM versements WHERE course_id = $1', [courseId])).rows[0].n) || 0;
  const ref = essais ? `${reference}-${essais + 1}` : reference;
  try {
    const p = await nangu.creerVersement({
      amount: montant, reference: ref, provider: fournisseur, payment: c.nangu_id,
      recipient: { phone: telephone, name: c.resto_nom },
      description: `Yobalema : commande n° ${courseId} (plats ${fcfa(c.montant_achat)} − commission ${fcfa(c.commission_resto)})`,
      metadata: { course_id: String(courseId), restaurant_id: String(c.restaurant_id) },
    });
    return (await query(
      `INSERT INTO versements (nangu_id, type, restaurant_id, course_id, telephone, fournisseur, montant, commission, frais, statut, reference)
       VALUES ($1, 'restaurant', $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [p.id, c.restaurant_id, courseId, telephone, fournisseur, p.amount || montant, Number(c.commission_resto) || 0, p.fee ?? null, p.status || 'pending', ref]
    )).rows[0];
  } catch (e) {
    // gardé en « erreur » : l'admin le voit et peut relancer
    return (await query(
      `INSERT INTO versements (type, restaurant_id, course_id, telephone, fournisseur, montant, commission, statut, erreur, reference)
       VALUES ('restaurant', $1, $2, $3, $4, $5, $6, 'erreur', $7, $8) RETURNING *`,
      [c.restaurant_id, courseId, telephone, fournisseur, montant, Number(c.commission_resto) || 0, raison(e), ref]
    )).rows[0];
  }
}

/** Nouvel état d'un versement (webhook payout.* ou relecture) ; versement réussi à un livreur → règlement inscrit. */
async function appliquerVersement(p) {
  if (!p || !p.id) return false;
  const v = (await query('SELECT * FROM versements WHERE nangu_id = $1', [p.id])).rows[0];
  if (!v) return false;
  await query(
    `UPDATE versements SET statut = $2, montant = COALESCE($3, montant), frais = COALESCE($4, frais), erreur = $5, maj_le = now() WHERE id = $1`,
    [v.id, p.status, p.amount ?? null, p.fee ?? null, p.failure_message || null]
  );
  if (p.status === 'succeeded' && v.type === 'livreur' && !v.regle) {
    const r = await query('UPDATE versements SET regle = TRUE WHERE id = $1 AND NOT regle RETURNING id', [v.id]);
    if (r.rows.length) {
      await query(
        `INSERT INTO mouvements (livreur_id, type, montant, libelle, reference, admin_id) VALUES ($1, 'reglement', $2, $3, $4, $5)`,
        [v.livreur_id, -(Number(p.amount) || v.montant), `Versé au livreur par ${v.fournisseur === 'wave' ? 'Wave' : 'Orange Money'} (Nangu)`, p.id, v.admin_id]
      );
    }
  }
  return true;
}

/** Relecture chez Nangu des versements pas encore terminés (secours au webhook). */
async function releverVersements() {
  if (!nangu.actif()) return 0;
  const r = await query(`SELECT nangu_id FROM versements WHERE nangu_id IS NOT NULL AND statut IN ('pending', 'processing', 'requires_review') LIMIT 50`);
  for (const { nangu_id: id } of r.rows) {
    try { await appliquerVersement(await nangu.lireVersement(id)); } catch (e) { console.error('Relève versement :', e.message); }
  }
  return r.rows.length;
}

/** Relance d'un versement à un restaurant raté (erreur, échec, annulé), par l'admin. */
async function relancerVersementRestaurant(courseId) {
  const dernier = (await query('SELECT statut FROM versements WHERE course_id = $1 ORDER BY id DESC LIMIT 1', [courseId])).rows[0];
  if (dernier && !['erreur', 'failed', 'canceled'].includes(dernier.statut)) throw erreur(409, 'Un versement est déjà en cours ou fait pour cette commande');
  const v = await verserRestaurant(courseId);
  if (!v) throw erreur(400, 'Cette commande ne donne pas lieu à un versement (pas livrée, pas payée en ligne ou sans restaurant)');
  return v;
}

const listerVersements = async ({ type } = {}) => (await query(
  `SELECT v.*, u.nom AS livreur_nom, r.nom AS restaurant_nom FROM versements v
   LEFT JOIN utilisateurs u ON u.id = v.livreur_id LEFT JOIN restaurants r ON r.id = v.restaurant_id
   ${type ? 'WHERE v.type = $1' : ''} ORDER BY v.id DESC LIMIT 100`, type ? [type] : []
)).rows;

// ------------------------------------------------------------------ remboursements

/** L'admin demande le remboursement d'une course payée en ligne : Nangu crée la demande. */
async function demanderRemboursement(io, courseId, { montant, motif } = {}) {
  const c = (await query('SELECT id, statut, paiement, paiement_statut, nangu_id, montant_du, prix, rembourse_le, remb_nangu_id FROM courses WHERE id = $1', [courseId])).rows[0];
  if (!c) throw erreur(404, 'Course introuvable');
  if (c.paiement === 'especes' || c.paiement_statut !== 'paye' || !c.nangu_id) throw erreur(400, 'Cette course n\'a pas été payée en ligne : rien à rembourser');
  if (c.rembourse_le) throw erreur(409, 'Cette course est déjà remboursée');
  if (c.remb_nangu_id) throw erreur(409, 'Un remboursement est déjà demandé pour cette course');
  const m = montant ? Math.round(Number(montant)) : null;
  if (m !== null && (!Number.isFinite(m) || m <= 0)) throw erreur(400, 'Montant invalide');
  let r;
  try {
    r = await nangu.rembourser(c.nangu_id, { ...(m ? { amount: m } : {}), reason: String(motif || 'Commande annulée').slice(0, 200) });
  } catch (e) { throw erreur(e.statutHttp === 409 ? 409 : 502, raison(e)); }
  await query(
    `UPDATE courses SET remb_nangu_id = $2, remb_demande_le = now(),
       statut = CASE WHEN statut IN ('livree', 'annulee') THEN statut ELSE 'annulee' END,
       annulee_le = CASE WHEN statut IN ('livree', 'annulee') THEN annulee_le ELSE now() END
     WHERE id = $1`, [courseId, r.id]
  );
  await diffuserMaj(io, courseId, { message: `Votre remboursement de ${fcfa(r.amount || m || c.montant_du || c.prix)} est en cours. Vous serez prévenu dès qu'il est fait.`, titre: 'Remboursement en cours' });
  return r;
}

/** Remboursement fait (webhook payment.refunded ou relecture) : course marquée remboursée, client prévenu. */
async function appliquerRemboursement(io, paiement, remboursement) {
  const pid = paiement && paiement.id;
  const c = pid && (await query('SELECT id, rembourse_le FROM courses WHERE nangu_id = $1', [pid])).rows[0];
  if (!c || c.rembourse_le) return false;
  const montant = Number((remboursement && remboursement.amount) || (paiement && paiement.amount_refunded)) || null;
  await query(
    `UPDATE courses SET rembourse_le = now(), rembourse_montant = $2, rembourse_ref = $3,
       statut = CASE WHEN statut IN ('livree', 'annulee') THEN statut ELSE 'annulee' END,
       annulee_le = CASE WHEN statut IN ('livree', 'annulee') THEN annulee_le ELSE now() END
     WHERE id = $1`, [c.id, montant, (remboursement && remboursement.id) || 'nangu']
  );
  await diffuserMaj(io, c.id, { message: `Vous avez été remboursé${montant ? ` de ${fcfa(montant)}` : ''}. Nous sommes désolés pour ce désagrément.`, titre: 'Remboursement effectué' });
  return true;
}

/** Relecture chez Nangu des remboursements demandés et pas encore faits. */
async function releverRemboursements(io) {
  if (!nangu.actif()) return 0;
  const r = await query('SELECT id, nangu_id, remb_nangu_id FROM courses WHERE remb_nangu_id IS NOT NULL AND rembourse_le IS NULL LIMIT 30');
  for (const x of r.rows) {
    try {
      const rf = await nangu.lireRemboursement(x.remb_nangu_id);
      if (rf.status === 'succeeded') await appliquerRemboursement(io, { id: x.nangu_id }, rf);
      else if (rf.status === 'canceled') await query('UPDATE courses SET remb_nangu_id = NULL, remb_demande_le = NULL WHERE id = $1', [x.id]);
    } catch (e) { console.error('Relève remboursement :', e.message); }
  }
  return r.rows.length;
}

module.exports = {
  verserLivreur, verserRestaurant, appliquerVersement, releverVersements, relancerVersementRestaurant, listerVersements,
  demanderRemboursement, appliquerRemboursement, releverRemboursements, EN_COURS,
};
