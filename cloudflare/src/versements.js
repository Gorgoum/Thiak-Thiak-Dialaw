// Versements et remboursements avec l'API Nangu Pay (version Cloudflare, même règles que src/versements.js).
//
//  - Versement à un livreur : sa part (solde positif) lui est envoyée par le téléphone de caisse de Nangu
//    (#144# Orange Money ou #2171# Wave). Quand l'opérateur confirme, le règlement s'inscrit tout seul.
//  - Versement à un restaurant : une commande de plats payée en ligne est livrée → Nangu verse au restaurant
//    le prix des plats moins la commission de Yobalema. Le livreur n'avance plus l'argent des plats.
//  - Remboursement : l'admin le demande, Nangu le crée (« à faire dans Wave Business »), puis prévient
//    quand il est fait : la course passe toute seule en « remboursée » et le client est prévenu.
import { MAINTENANT } from './db.js';
import { HttpErreur } from './outils.js';
import * as nangu from './nangu.js';
import { diffuserMaj } from './courses-service.js';
import { solde, inscrireCoursesLivrees } from './argent.js';
import { parametres } from './tarifs.js';

const fcfa = (n) => Number(n || 0).toLocaleString('fr-FR') + ' FCFA';
const FOURNISSEURS = ['wave', 'orange_money'];

function raison(e) {
  if (e.code === 'insufficient_permissions') return 'La clé Nangu n\'a pas le droit de faire des versements (clé « avec versements » à créer dans la console Nangu).';
  if (e.code === 'no_orange_account' || e.code === 'no_wave_account') return 'Le téléphone de caisse Nangu n\'a pas de compte pour cet opérateur.';
  return e.message || 'Erreur Nangu';
}

// ------------------------------------------------------------------ versements

/**
 * Versement lié au paiement du client. Si Nangu n'a pas reconnu ce paiement (validé à la main par l'admin),
 * il refuse (« on ne verse que l'argent déjà reçu ») : on refait la demande sans le lien au paiement.
 */
async function creerVersementLie(env, corps) {
  try { return await nangu.creerVersement(env, corps); }
  catch (e) {
    if (!corps.payment || !(e.code === 'payment_not_paid' || (e.statutHttp === 409 && /pending|reçu/i.test(e.message || '')))) throw e;
    const { payment, ...sans } = corps;
    return nangu.creerVersement(env, { ...sans, reference: `${corps.reference}-M` });
  }
}

export async function verserLivreur(c, livreurId, { fournisseur, adminId }) {
  const l = (await c.db.query(`SELECT id, nom, telephone FROM utilisateurs WHERE id = $1 AND role = 'livreur'`, [livreurId])).rows[0];
  if (!l) throw new HttpErreur(404, 'Livreur introuvable');
  if (!FOURNISSEURS.includes(fournisseur)) throw new HttpErreur(400, 'Choisissez Wave ou Orange Money');
  const enCours = (await c.db.query(`SELECT id FROM versements WHERE livreur_id = $1 AND statut IN ('pending', 'processing', 'requires_review')`, [livreurId])).rows[0];
  if (enCours) throw new HttpErreur(409, 'Un versement à ce livreur est déjà en cours');
  const toutDu = await solde(c, livreurId);
  // les courses payées en ligne pas encore confirmées par le client seront versées automatiquement : pas deux fois
  const attendu = Number((await c.db.query(
    `SELECT coalesce(sum(m.montant), 0) AS n FROM mouvements m JOIN courses co ON co.id = m.course_id
     WHERE m.livreur_id = $1 AND m.type = 'course' AND co.paiement <> 'especes' AND co.paiement_statut = 'paye'
       AND co.client_confirme_le IS NULL`, [livreurId])).rows[0].n) || 0;
  const s = toutDu - attendu;
  if (s <= 0) throw new HttpErreur(400, attendu ? 'Ce qui reste dû sera versé automatiquement quand les clients auront confirmé leur arrivée' : 'La plateforme ne doit rien à ce livreur');
  if (!nangu.actif(c.env)) throw new HttpErreur(400, 'Paiement en ligne non configuré (clé Nangu absente)');
  const reference = `YOB-LIV-${livreurId}-${Date.now().toString(36)}`;
  let p;
  try {
    p = await nangu.creerVersement(c.env, {
      amount: s, reference, provider: fournisseur,
      recipient: { phone: l.telephone, name: l.nom },
      description: `Yobalema : part du livreur ${l.nom}`,
      metadata: { livreur_id: String(livreurId) },
    });
  } catch (e) { throw new HttpErreur(e.statutHttp === 403 ? 403 : 502, raison(e)); }
  return (await c.db.query(
    `INSERT INTO versements (nangu_id, type, livreur_id, telephone, fournisseur, montant, frais, statut, reference, admin_id)
     VALUES ($1, 'livreur', $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [p.id, livreurId, l.telephone, fournisseur, p.amount || s, p.fee ?? null, p.status || 'pending', reference, adminId || null]
  )).rows[0];
}

export async function verserRestaurant(c, courseId) {
  const x = (await c.db.query(
    `SELECT co.id, co.statut, co.paiement, co.paiement_statut, co.nangu_id, co.montant_achat, co.commission_resto, co.restaurant_id,
            r.nom AS resto_nom, r.telephone AS resto_tel, r.versement_tel, r.versement_fournisseur
     FROM courses co JOIN restaurants r ON r.id = co.restaurant_id WHERE co.id = $1`, [Number(courseId)]
  )).rows[0];
  if (!x || x.statut !== 'livree' || x.paiement === 'especes' || x.paiement_statut !== 'paye') return null;
  if ((await c.db.query(`SELECT id FROM versements WHERE course_id = $1 AND type = 'restaurant' AND statut NOT IN ('failed', 'canceled', 'erreur')`, [x.id])).rows.length) return null;
  const montant = Math.max(0, (Number(x.montant_achat) || 0) - (Number(x.commission_resto) || 0));
  if (!montant) return null;
  const telephone = x.versement_tel || x.resto_tel;
  const fournisseur = FOURNISSEURS.includes(x.versement_fournisseur) ? x.versement_fournisseur : 'wave';
  const essais = Number((await c.db.query("SELECT COUNT(*) AS n FROM versements WHERE course_id = $1 AND type = 'restaurant'", [x.id])).rows[0].n) || 0;
  const ref = essais ? `YOB-RESTO-${x.id}-${essais + 1}` : `YOB-RESTO-${x.id}`;
  try {
    const p = await creerVersementLie(c.env, {
      amount: montant, reference: ref, provider: fournisseur, payment: x.nangu_id,
      recipient: { phone: telephone, name: x.resto_nom },
      description: `Yobalema : commande n° ${x.id} (plats ${fcfa(x.montant_achat)} − commission ${fcfa(x.commission_resto)})`,
      metadata: { course_id: String(x.id), restaurant_id: String(x.restaurant_id) },
    });
    return (await c.db.query(
      `INSERT INTO versements (nangu_id, type, restaurant_id, course_id, telephone, fournisseur, montant, commission, frais, statut, reference)
       VALUES ($1, 'restaurant', $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [p.id, x.restaurant_id, x.id, telephone, fournisseur, p.amount || montant, Number(x.commission_resto) || 0, p.fee ?? null, p.status || 'pending', ref]
    )).rows[0];
  } catch (e) {
    return (await c.db.query(
      `INSERT INTO versements (type, restaurant_id, course_id, telephone, fournisseur, montant, commission, statut, erreur, reference)
       VALUES ('restaurant', $1, $2, $3, $4, $5, $6, 'erreur', $7, $8) RETURNING *`,
      [x.restaurant_id, x.id, telephone, fournisseur, montant, Number(x.commission_resto) || 0, raison(e), ref]
    )).rows[0];
  }
}

/** Course payée en ligne et terminée : Nangu verse au chauffeur le prix de la course moins la commission de la console. */
export async function verserChauffeurCourse(c, courseId) {
  const x = (await c.db.query(
    `SELECT co.id, co.statut, co.paiement, co.paiement_statut, co.nangu_id, co.prix, co.frais_service, co.frais_achat, co.livreur_id,
            u.nom AS livreur_nom, u.telephone AS livreur_tel
     FROM courses co JOIN utilisateurs u ON u.id = co.livreur_id WHERE co.id = $1`, [Number(courseId)]
  )).rows[0];
  if (!x || x.statut !== 'livree' || x.paiement === 'especes' || x.paiement_statut !== 'paye') return null;
  if ((await c.db.query(`SELECT id FROM versements WHERE course_id = $1 AND type = 'livreur' AND statut NOT IN ('failed', 'canceled', 'erreur')`, [x.id])).rows.length) return null;
  const prixCourse = Math.max(0, (Number(x.prix) || 0) - (Number(x.frais_service) || 0) - (Number(x.frais_achat) || 0));
  if (!prixCourse) return null;
  const fournisseur = FOURNISSEURS.includes(x.paiement) ? x.paiement : 'wave';
  const essais = Number((await c.db.query("SELECT COUNT(*) AS n FROM versements WHERE course_id = $1 AND type = 'livreur'", [x.id])).rows[0].n) || 0;
  const ref = essais ? `YOB-COURSE-${x.id}-${essais + 1}` : `YOB-COURSE-${x.id}`;
  try {
    const p = await creerVersementLie(c.env, {
      product_amount: prixCourse, payment: x.nangu_id, reference: ref, provider: fournisseur,
      recipient: { phone: x.livreur_tel, name: x.livreur_nom },
      description: `Yobalema : course n° ${x.id}`,
      metadata: { course_id: String(x.id), livreur_id: String(x.livreur_id) },
    });
    const b = p.breakdown || {};
    return (await c.db.query(
      `INSERT INTO versements (nangu_id, type, livreur_id, course_id, telephone, fournisseur, montant, commission, frais, statut, reference)
       VALUES ($1, 'livreur', $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [p.id, x.livreur_id, x.id, x.livreur_tel, fournisseur, p.amount || prixCourse, b.commission ?? null, p.fee ?? b.operator_fee ?? null, p.status || 'pending', ref]
    )).rows[0];
  } catch (e) {
    return (await c.db.query(
      `INSERT INTO versements (type, livreur_id, course_id, telephone, fournisseur, montant, statut, erreur, reference)
       VALUES ('livreur', $1, $2, $3, $4, $5, 'erreur', $6, $7) RETURNING *`,
      [x.livreur_id, x.id, x.livreur_tel, fournisseur, prixCourse, raison(e), ref]
    )).rows[0];
  }
}

export async function verserApresConfirmation(c, courseId) {
  const chauffeur = await verserChauffeurCourse(c, courseId).catch((e) => { console.error('Versement chauffeur :', e.message); return null; });
  const resto = await verserRestaurant(c, courseId).catch((e) => { console.error('Versement restaurant :', e.message); return null; });
  return { chauffeur, resto };
}

export async function confirmerArriveeClient(c, code) {
  const x = (await c.db.query('SELECT id, statut, client_confirme_le FROM courses WHERE suivi_token = $1', [String(code)])).rows[0];
  if (!x) throw new HttpErreur(404, 'Course introuvable');
  if (x.client_confirme_le) return { deja: true };
  if (!['recuperee', 'livree'].includes(x.statut)) throw new HttpErreur(409, 'La course n\'est pas encore en route vers vous');
  if (x.statut === 'recuperee') {
    await c.db.query(`UPDATE courses SET statut = 'livree', livree_le = ${MAINTENANT} WHERE id = $1 AND statut = 'recuperee'`, [x.id]);
    await inscrireCoursesLivrees(c, x.id);
  }
  await c.db.query(`UPDATE courses SET client_confirme_le = ${MAINTENANT} WHERE id = $1 AND client_confirme_le IS NULL`, [x.id]);
  await diffuserMaj(c, x.id, { notifierClient: false });
  return verserApresConfirmation(c, x.id);
}

export async function confirmerDOffice(c) {
  const limite = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const r = await c.db.query(
    `UPDATE courses SET client_confirme_le = ${MAINTENANT}
     WHERE statut = 'livree' AND client_confirme_le IS NULL AND paiement <> 'especes' AND paiement_statut = 'paye'
       AND livree_le < $1 RETURNING id`, [limite]
  );
  for (const x of r.rows) await verserApresConfirmation(c, x.id);
  return r.rows.length;
}


/** Ce que coûte au client l'annulation d'une course payée : frais de paiement + dédommagement du chauffeur. */
function calculerAnnulation(x, p) {
  const paye = Number(x.montant_du) || (Number(x.prix) || 0) + (x.restaurant_id ? Number(x.montant_achat) || 0 : 0);
  const pct = Number(x.paiement === 'orange_money' ? p.frais_om_pct : p.frais_wave_pct) || 0;
  const fraisPaiement = Math.min(paye, Math.ceil((paye * pct) / 100));
  const voulu = x.livreur_id ? Math.max(0, Math.round(Number(p.indemnite_annulation ?? 200) || 0)) : 0;
  const indemnite = Math.min(voulu, paye - fraisPaiement);
  return { paye, frais_paiement: fraisPaiement, indemnite, rembourse: paye - fraisPaiement - indemnite };
}
const COLS_ANNUL = 'id, statut, paiement, paiement_statut, prix, montant_du, montant_achat, restaurant_id, livreur_id, nangu_id, rembourse_le, remb_nangu_id';

export async function devisAnnulation(c, code) {
  const x = (await c.db.query(`SELECT ${COLS_ANNUL} FROM courses WHERE suivi_token = $1`, [String(code)])).rows[0];
  if (!x) throw new HttpErreur(404, 'Course introuvable');
  if (x.paiement === 'especes' || x.paiement_statut !== 'paye') throw new HttpErreur(400, 'Cette course n\'est pas payée en ligne');
  if (x.rembourse_le || x.remb_nangu_id) throw new HttpErreur(409, 'Le remboursement est déjà en cours');
  if (x.restaurant_id) throw new HttpErreur(409, 'Vos plats sont déjà en préparation : pour annuler, appelez Yobalema Yène.');
  if (x.statut !== 'acceptee') throw new HttpErreur(409, x.statut === 'recuperee' ? 'La course a déjà commencé : elle ne peut plus être annulée.' : 'Cette course ne peut plus être annulée.');
  return { x, ...calculerAnnulation(x, await parametres(c.db)) };
}

async function verserIndemnite(c, courseId, livreurId, montant) {
  const l = (await c.db.query('SELECT nom, telephone FROM utilisateurs WHERE id = $1', [livreurId])).rows[0];
  const co = (await c.db.query('SELECT paiement FROM courses WHERE id = $1', [courseId])).rows[0];
  const fournisseur = FOURNISSEURS.includes(co.paiement) ? co.paiement : 'wave';
  const ref = `YOB-ANNUL-${courseId}`;
  try {
    const p = await nangu.creerVersement(c.env, {
      amount: montant, reference: ref, provider: fournisseur, recipient: { phone: l.telephone, name: l.nom },
      description: `Yobalema : dédommagement, course n° ${courseId} annulée par le client`,
      metadata: { course_id: String(courseId), livreur_id: String(livreurId), motif: 'annulation' },
    });
    await c.db.query(
      `INSERT INTO versements (nangu_id, type, livreur_id, course_id, telephone, fournisseur, montant, frais, statut, reference)
       VALUES ($1, 'livreur', $2, $3, $4, $5, $6, $7, $8, $9)`,
      [p.id, livreurId, courseId, l.telephone, fournisseur, p.amount || montant, p.fee ?? null, p.status || 'pending', ref]
    );
  } catch (e) {
    await c.db.query(
      `INSERT INTO versements (type, livreur_id, course_id, telephone, fournisseur, montant, statut, erreur, reference)
       VALUES ('livreur', $1, $2, $3, $4, $5, 'erreur', $6, $7)`,
      [livreurId, courseId, l.telephone, fournisseur, montant, raison(e), ref]
    );
  }
}

export async function annulerPayeeParClient(c, code) {
  const d = await devisAnnulation(c, code);
  const { x } = d;
  if (d.rembourse > 0) await demanderRemboursement(c, x.id, { montant: d.rembourse, motif: 'Course annulée par le client' });
  else await c.db.query(`UPDATE courses SET statut = 'annulee', annulee_le = ${MAINTENANT} WHERE id = $1`, [x.id]);
  await c.db.query('UPDATE courses SET frais_annulation = $2 WHERE id = $1', [x.id, d.paye - d.rembourse]);
  if (d.indemnite > 0 && x.livreur_id) {
    await c.db.query(`INSERT INTO mouvements (livreur_id, type, montant, libelle, reference) VALUES ($1, 'ajustement', $2, $3, $4)`,
      [x.livreur_id, d.indemnite, `Dédommagement : course n° ${x.id} annulée par le client`, `annulation-${x.id}`]);
    await verserIndemnite(c, x.id, x.livreur_id, d.indemnite);
  }
  const { x: _x, ...reste } = d;
  return { ...reste, course_id: x.id, livreur_id: x.livreur_id };
}

export async function appliquerVersement(c, p) {
  if (!p || !p.id) return false;
  const v = (await c.db.query('SELECT * FROM versements WHERE nangu_id = $1', [p.id])).rows[0];
  if (!v) return false;
  await c.db.query(
    `UPDATE versements SET statut = $2, montant = COALESCE($3, montant), frais = COALESCE($4, frais), erreur = $5, maj_le = ${MAINTENANT} WHERE id = $1`,
    [v.id, p.status, p.amount ?? null, p.fee ?? null, p.failure_message || null]
  );
  if (p.status === 'succeeded' && v.type === 'livreur' && !v.regle) {
    const r = await c.db.query('UPDATE versements SET regle = 1 WHERE id = $1 AND regle = 0 RETURNING id', [v.id]);
    if (r.rows.length) {
      // versement d'une course : il solde ce que le registre devait pour cette course (commission de la console Nangu)
      const duCourse = v.course_id ? (await c.db.query("SELECT montant FROM mouvements WHERE course_id = $1 AND type = 'course'", [v.course_id])).rows[0] : null;
      const verse = Number(p.amount) || v.montant;
      await c.db.query(
        `INSERT INTO mouvements (livreur_id, type, montant, libelle, reference, admin_id) VALUES ($1, 'reglement', $2, $3, $4, $5)`,
        [v.livreur_id, -(duCourse ? Number(duCourse.montant) : verse),
          `${v.course_id ? `Course n° ${v.course_id} : ` : ''}${verse.toLocaleString('fr-FR')} FCFA versés par ${v.fournisseur === 'wave' ? 'Wave' : 'Orange Money'} (Nangu)`, p.id, v.admin_id]
      );
    }
  }
  return true;
}

export async function releverVersements(c) {
  if (!nangu.actif(c.env)) return 0;
  const r = await c.db.query(`SELECT nangu_id FROM versements WHERE nangu_id IS NOT NULL AND statut IN ('pending', 'processing', 'requires_review') LIMIT 50`);
  for (const { nangu_id: id } of r.rows) {
    try { await appliquerVersement(c, await nangu.lireVersement(c.env, id)); } catch (e) { console.error('Relève versement :', e.message); }
  }
  return r.rows.length;
}

export async function relancerVersementRestaurant(c, courseId, type = 'restaurant') {
  if (type === 'livreur') {
    const d = (await c.db.query("SELECT statut FROM versements WHERE course_id = $1 AND type = 'livreur' ORDER BY id DESC LIMIT 1", [Number(courseId)])).rows[0];
    if (d && !['erreur', 'failed', 'canceled'].includes(d.statut)) throw new HttpErreur(409, 'Un versement est déjà en cours ou fait pour cette course');
    const v = await verserChauffeurCourse(c, courseId);
    if (!v) throw new HttpErreur(400, 'Cette course ne donne pas lieu à un versement (pas terminée ou pas payée en ligne)');
    return v;
  }
  const dernier = (await c.db.query("SELECT statut FROM versements WHERE course_id = $1 AND type = 'restaurant' ORDER BY id DESC LIMIT 1", [Number(courseId)])).rows[0];
  if (dernier && !['erreur', 'failed', 'canceled'].includes(dernier.statut)) throw new HttpErreur(409, 'Un versement est déjà en cours ou fait pour cette commande');
  const v = await verserRestaurant(c, courseId);
  if (!v) throw new HttpErreur(400, 'Cette commande ne donne pas lieu à un versement (pas livrée, pas payée en ligne ou sans restaurant)');
  return v;
}

export const listerVersements = async (c, { type } = {}) => (await c.db.query(
  `SELECT v.*, u.nom AS livreur_nom, r.nom AS restaurant_nom FROM versements v
   LEFT JOIN utilisateurs u ON u.id = v.livreur_id LEFT JOIN restaurants r ON r.id = v.restaurant_id
   ${type ? 'WHERE v.type = $1' : ''} ORDER BY v.id DESC LIMIT 100`, type ? [type] : []
)).rows;

// ------------------------------------------------------------------ remboursements

export async function demanderRemboursement(c, courseId, { montant, motif } = {}) {
  const x = (await c.db.query('SELECT id, statut, paiement, paiement_statut, nangu_id, montant_du, prix, rembourse_le, remb_nangu_id FROM courses WHERE id = $1', [Number(courseId)])).rows[0];
  if (!x) throw new HttpErreur(404, 'Course introuvable');
  if (x.paiement === 'especes' || x.paiement_statut !== 'paye' || !x.nangu_id) throw new HttpErreur(400, 'Cette course n\'a pas été payée en ligne : rien à rembourser');
  if (x.rembourse_le) throw new HttpErreur(409, 'Cette course est déjà remboursée');
  if (x.remb_nangu_id) throw new HttpErreur(409, 'Un remboursement est déjà demandé pour cette course');
  const m = montant ? Math.round(Number(montant)) : null;
  if (m !== null && (!Number.isFinite(m) || m <= 0)) throw new HttpErreur(400, 'Montant invalide');
  let r;
  try {
    r = await nangu.rembourser(c.env, x.nangu_id, { ...(m ? { amount: m } : {}), reason: String(motif || 'Commande annulée').slice(0, 200) });
  } catch (e) { throw new HttpErreur(e.statutHttp === 409 ? 409 : 502, raison(e)); }
  await c.db.query(
    `UPDATE courses SET remb_nangu_id = $2, remb_demande_le = ${MAINTENANT},
       statut = CASE WHEN statut IN ('livree', 'annulee') THEN statut ELSE 'annulee' END,
       annulee_le = CASE WHEN statut IN ('livree', 'annulee') THEN annulee_le ELSE ${MAINTENANT} END
     WHERE id = $1`, [x.id, r.id]
  );
  await diffuserMaj(c, x.id, { message: `Votre remboursement de ${fcfa(r.amount || m || x.montant_du || x.prix)} est en cours. Vous serez prévenu dès qu'il est fait.`, titre: 'Remboursement en cours' });
  return r;
}

export async function appliquerRemboursement(c, paiement, remboursement) {
  const pid = paiement && paiement.id;
  const x = pid && (await c.db.query('SELECT id, rembourse_le FROM courses WHERE nangu_id = $1', [pid])).rows[0];
  if (!x || x.rembourse_le) return false;
  const montant = Number((remboursement && remboursement.amount) || (paiement && paiement.amount_refunded)) || null;
  await c.db.query(
    `UPDATE courses SET rembourse_le = ${MAINTENANT}, rembourse_montant = $2, rembourse_ref = $3,
       statut = CASE WHEN statut IN ('livree', 'annulee') THEN statut ELSE 'annulee' END,
       annulee_le = CASE WHEN statut IN ('livree', 'annulee') THEN annulee_le ELSE ${MAINTENANT} END
     WHERE id = $1`, [x.id, montant, (remboursement && remboursement.id) || 'nangu']
  );
  await diffuserMaj(c, x.id, { message: `Vous avez été remboursé${montant ? ` de ${fcfa(montant)}` : ''}. Nous sommes désolés pour ce désagrément.`, titre: 'Remboursement effectué' });
  return true;
}

export async function releverRemboursements(c) {
  if (!nangu.actif(c.env)) return 0;
  const r = await c.db.query('SELECT id, nangu_id, remb_nangu_id FROM courses WHERE remb_nangu_id IS NOT NULL AND rembourse_le IS NULL LIMIT 30');
  for (const x of r.rows) {
    try {
      const rf = await nangu.lireRemboursement(c.env, x.remb_nangu_id);
      if (rf.status === 'succeeded') await appliquerRemboursement(c, { id: x.nangu_id }, rf);
      else if (rf.status === 'canceled') await c.db.query('UPDATE courses SET remb_nangu_id = NULL, remb_demande_le = NULL WHERE id = $1', [x.id]);
    } catch (e) { console.error('Relève remboursement :', e.message); }
  }
  return r.rows.length;
}
