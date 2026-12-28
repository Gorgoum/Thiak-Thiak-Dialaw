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

/**
 * Versement lié au paiement du client. Si Nangu n'a pas reconnu ce paiement (validé à la main par l'admin),
 * il refuse (« on ne verse que l'argent déjà reçu ») : on refait la demande sans le lien au paiement.
 */
async function creerVersementLie(corps) {
  try { return await nangu.creerVersement(corps); }
  catch (e) {
    if (!corps.payment || !(e.code === 'payment_not_paid' || (e.statutHttp === 409 && /pending|reçu/i.test(e.message || '')))) throw e;
    const { payment, ...sans } = corps;
    return nangu.creerVersement({ ...sans, reference: `${corps.reference}-M` });
  }
}

/** Verse à un livreur ce que la plateforme lui doit (son solde positif). */
async function verserLivreur(livreurId, { fournisseur, adminId }) {
  const argent = require('./argent');
  const l = (await query(`SELECT id, nom, telephone FROM utilisateurs WHERE id = $1 AND role = 'livreur'`, [livreurId])).rows[0];
  if (!l) throw erreur(404, 'Livreur introuvable');
  if (!FOURNISSEURS.includes(fournisseur)) throw erreur(400, 'Choisissez Wave ou Orange Money');
  const enCours = (await query(`SELECT id FROM versements WHERE livreur_id = $1 AND statut IN ('pending', 'processing', 'requires_review')`, [livreurId])).rows[0];
  if (enCours) throw erreur(409, 'Un versement à ce livreur est déjà en cours');
  const toutDu = await argent.solde(livreurId);
  // les courses payées en ligne pas encore confirmées par le client seront versées automatiquement : pas deux fois
  const attendu = Number((await query(
    `SELECT coalesce(sum(m.montant), 0) AS n FROM mouvements m JOIN courses co ON co.id = m.course_id
     WHERE m.livreur_id = $1 AND m.type = 'course' AND co.paiement <> 'especes' AND co.paiement_statut = 'paye'
       AND co.client_confirme_le IS NULL`, [livreurId])).rows[0].n) || 0;
  const s = toutDu - attendu;
  if (s <= 0) throw erreur(400, attendu ? 'Ce qui reste dû sera versé automatiquement quand les clients auront confirmé leur arrivée' : 'La plateforme ne doit rien à ce livreur');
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
  if ((await query(`SELECT id FROM versements WHERE course_id = $1 AND type = 'restaurant' AND statut <> 'failed' AND statut <> 'canceled' AND statut <> 'erreur'`, [courseId])).rows.length) return null;
  const montant = Math.max(0, (Number(c.montant_achat) || 0) - (Number(c.commission_resto) || 0));
  if (!montant) return null;
  const telephone = c.versement_tel || c.resto_tel;
  const fournisseur = FOURNISSEURS.includes(c.versement_fournisseur) ? c.versement_fournisseur : 'wave';
  const reference = `YOB-RESTO-${courseId}`;
  // un essai raté (erreur, échec, annulé) garde la référence : un nouvel essai prend un suffixe
  const essais = Number((await query("SELECT COUNT(*) AS n FROM versements WHERE course_id = $1 AND type = 'restaurant'", [courseId])).rows[0].n) || 0;
  const ref = essais ? `${reference}-${essais + 1}` : reference;
  try {
    const p = await creerVersementLie({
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

/**
 * Course payée en ligne et terminée : Nangu verse au chauffeur le prix de la course (hors frais de la plateforme)
 * moins la commission réglée dans la console Nangu. Une seule fois par course.
 */
async function verserChauffeurCourse(courseId) {
  const c = (await query(
    `SELECT c.id, c.statut, c.paiement, c.paiement_statut, c.nangu_id, c.prix, c.frais_service, c.frais_achat, c.livreur_id,
            u.nom AS livreur_nom, u.telephone AS livreur_tel
     FROM courses c JOIN utilisateurs u ON u.id = c.livreur_id WHERE c.id = $1`, [courseId]
  )).rows[0];
  if (!c || c.statut !== 'livree' || c.paiement === 'especes' || c.paiement_statut !== 'paye') return null;
  if ((await query(`SELECT id FROM versements WHERE course_id = $1 AND type = 'livreur' AND statut NOT IN ('failed', 'canceled', 'erreur')`, [courseId])).rows.length) return null;
  const prixCourse = Math.max(0, (Number(c.prix) || 0) - (Number(c.frais_service) || 0) - (Number(c.frais_achat) || 0));
  if (!prixCourse) return null;
  const fournisseur = FOURNISSEURS.includes(c.paiement) ? c.paiement : 'wave';
  const essais = Number((await query("SELECT COUNT(*) AS n FROM versements WHERE course_id = $1 AND type = 'livreur'", [courseId])).rows[0].n) || 0;
  const ref = essais ? `YOB-COURSE-${courseId}-${essais + 1}` : `YOB-COURSE-${courseId}`;
  try {
    const p = await creerVersementLie({
      product_amount: prixCourse, payment: c.nangu_id, reference: ref, provider: fournisseur,
      recipient: { phone: c.livreur_tel, name: c.livreur_nom },
      description: `Yobalema : course n° ${courseId}`,
      metadata: { course_id: String(courseId), livreur_id: String(c.livreur_id) },
    });
    const b = p.breakdown || {};
    return (await query(
      `INSERT INTO versements (nangu_id, type, livreur_id, course_id, telephone, fournisseur, montant, commission, frais, statut, reference)
       VALUES ($1, 'livreur', $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [p.id, c.livreur_id, courseId, c.livreur_tel, fournisseur, p.amount || prixCourse, b.commission ?? null, p.fee ?? b.operator_fee ?? null, p.status || 'pending', ref]
    )).rows[0];
  } catch (e) {
    return (await query(
      `INSERT INTO versements (type, livreur_id, course_id, telephone, fournisseur, montant, statut, erreur, reference)
       VALUES ('livreur', $1, $2, $3, $4, $5, 'erreur', $6, $7) RETURNING *`,
      [c.livreur_id, courseId, c.livreur_tel, fournisseur, prixCourse, raison(e), ref]
    )).rows[0];
  }
}

/** Course terminée et confirmée (par le client, ou d'office) : versements au chauffeur et au restaurant. */
async function verserApresConfirmation(courseId) {
  const chauffeur = await verserChauffeurCourse(courseId).catch((e) => { console.error('Versement chauffeur :', e.message); return null; });
  const resto = await verserRestaurant(courseId).catch((e) => { console.error('Versement restaurant :', e.message); return null; });
  return { chauffeur, resto };
}

/** Le client confirme son arrivée (ou la réception) : la course est terminée si besoin, puis les versements partent. */
async function confirmerArriveeClient(io, code) {
  const argent = require('./argent');
  const c = (await query('SELECT id, statut, client_confirme_le, livreur_id FROM courses WHERE suivi_token = $1', [String(code)])).rows[0];
  if (!c) throw erreur(404, 'Course introuvable');
  if (c.client_confirme_le) return { deja: true };
  if (!['recuperee', 'livree'].includes(c.statut)) throw erreur(409, 'La course n\'est pas encore en route vers vous');
  if (c.statut === 'recuperee') {
    await query("UPDATE courses SET statut = 'livree', livree_le = now() WHERE id = $1 AND statut = 'recuperee'", [c.id]);
    await argent.inscrireCoursesLivrees(c.id);
  }
  await query('UPDATE courses SET client_confirme_le = now() WHERE id = $1 AND client_confirme_le IS NULL', [c.id]);
  await diffuserMaj(io, c.id, { notifierClient: false });
  return verserApresConfirmation(c.id);
}

/** Sans confirmation du client 2 h après la fin : confirmée d'office, le chauffeur est payé quand même. */
async function confirmerDOffice() {
  const r = await query(
    `UPDATE courses SET client_confirme_le = now()
     WHERE statut = 'livree' AND client_confirme_le IS NULL AND paiement <> 'especes' AND paiement_statut = 'paye'
       AND livree_le < now() - interval '2 hours' RETURNING id`
  );
  for (const x of r.rows) await verserApresConfirmation(x.id);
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

async function devisAnnulation(code) {
  const x = (await query(`SELECT ${COLS_ANNUL} FROM courses WHERE suivi_token = $1`, [String(code)])).rows[0];
  if (!x) throw erreur(404, 'Course introuvable');
  if (x.paiement === 'especes' || x.paiement_statut !== 'paye') throw erreur(400, 'Cette course n\'est pas payée en ligne');
  if (x.rembourse_le || x.remb_nangu_id) throw erreur(409, 'Le remboursement est déjà en cours');
  if (x.restaurant_id) throw erreur(409, 'Vos plats sont déjà en préparation : pour annuler, appelez Yobalema Yène.');
  if (x.statut !== 'acceptee') throw erreur(409, x.statut === 'recuperee' ? 'La course a déjà commencé : elle ne peut plus être annulée.' : 'Cette course ne peut plus être annulée.');
  return { x, ...calculerAnnulation(x, await require('./tarifs').parametres()) };
}

/** Dédommagement du chauffeur, versé par Nangu (montant exact, sans commission). */
async function verserIndemnite(courseId, livreurId, montant) {
  const l = (await query('SELECT nom, telephone FROM utilisateurs WHERE id = $1', [livreurId])).rows[0];
  const c = (await query('SELECT paiement, nangu_id FROM courses WHERE id = $1', [courseId])).rows[0];
  const fournisseur = FOURNISSEURS.includes(c.paiement) ? c.paiement : 'wave';
  const ref = `YOB-ANNUL-${courseId}`;
  try {
    const p = await nangu.creerVersement({
      amount: montant, reference: ref, provider: fournisseur, recipient: { phone: l.telephone, name: l.nom },
      description: `Yobalema : dédommagement, course n° ${courseId} annulée par le client`,
      metadata: { course_id: String(courseId), livreur_id: String(livreurId), motif: 'annulation' },
    });
    await query(
      `INSERT INTO versements (nangu_id, type, livreur_id, course_id, telephone, fournisseur, montant, frais, statut, reference)
       VALUES ($1, 'livreur', $2, $3, $4, $5, $6, $7, $8, $9)`,
      [p.id, livreurId, courseId, l.telephone, fournisseur, p.amount || montant, p.fee ?? null, p.status || 'pending', ref]
    );
  } catch (e) {
    await query(
      `INSERT INTO versements (type, livreur_id, course_id, telephone, fournisseur, montant, statut, erreur, reference)
       VALUES ('livreur', $1, $2, $3, $4, $5, 'erreur', $6, $7)`,
      [livreurId, courseId, l.telephone, fournisseur, montant, raison(e), ref]
    );
  }
}

/** Le client annule une course payée : remboursé moins les frais ; le chauffeur est dédommagé. */
async function annulerPayeeParClient(io, code) {
  const d = await devisAnnulation(code);
  const { x } = d;
  if (d.rembourse > 0) await demanderRemboursement(io, x.id, { montant: d.rembourse, motif: 'Course annulée par le client' });
  else await query("UPDATE courses SET statut = 'annulee', annulee_le = now() WHERE id = $1", [x.id]);
  await query('UPDATE courses SET frais_annulation = $2 WHERE id = $1', [x.id, d.paye - d.rembourse]);
  if (d.indemnite > 0 && x.livreur_id) {
    await query(`INSERT INTO mouvements (livreur_id, type, montant, libelle, reference) VALUES ($1, 'ajustement', $2, $3, $4)`,
      [x.livreur_id, d.indemnite, `Dédommagement : course n° ${x.id} annulée par le client`, `annulation-${x.id}`]);
    await verserIndemnite(x.id, x.livreur_id, d.indemnite);
  }
  const { x: _x, ...reste } = d;
  return { ...reste, course_id: x.id, livreur_id: x.livreur_id };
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
      // versement d'une course : il solde ce que le registre devait pour cette course (la commission est celle de la console Nangu)
      const duCourse = v.course_id ? (await query("SELECT montant FROM mouvements WHERE course_id = $1 AND type = 'course'", [v.course_id])).rows[0] : null;
      const verse = Number(p.amount) || v.montant;
      await query(
        `INSERT INTO mouvements (livreur_id, type, montant, libelle, reference, admin_id) VALUES ($1, 'reglement', $2, $3, $4, $5)`,
        [v.livreur_id, -(duCourse ? Number(duCourse.montant) : verse),
          `${v.course_id ? `Course n° ${v.course_id} : ` : ''}${verse.toLocaleString('fr-FR')} FCFA versés par ${v.fournisseur === 'wave' ? 'Wave' : 'Orange Money'} (Nangu)`, p.id, v.admin_id]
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
async function relancerVersementRestaurant(courseId, type = 'restaurant') {
  if (type === 'livreur') {
    const d = (await query("SELECT statut FROM versements WHERE course_id = $1 AND type = 'livreur' ORDER BY id DESC LIMIT 1", [courseId])).rows[0];
    if (d && !['erreur', 'failed', 'canceled'].includes(d.statut)) throw erreur(409, 'Un versement est déjà en cours ou fait pour cette course');
    const v = await verserChauffeurCourse(courseId);
    if (!v) throw erreur(400, 'Cette course ne donne pas lieu à un versement (pas terminée ou pas payée en ligne)');
    return v;
  }
  const dernier = (await query("SELECT statut FROM versements WHERE course_id = $1 AND type = 'restaurant' ORDER BY id DESC LIMIT 1", [courseId])).rows[0];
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
  devisAnnulation, annulerPayeeParClient, verserLivreur, verserRestaurant, verserChauffeurCourse, verserApresConfirmation, confirmerArriveeClient, confirmerDOffice, appliquerVersement, releverVersements, relancerVersementRestaurant, listerVersements,
  demanderRemboursement, appliquerRemboursement, releverRemboursements, EN_COURS,
};
