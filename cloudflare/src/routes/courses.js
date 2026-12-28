// Routes publiques côté client : pas de compte, le client est identifié par le code de suivi de sa course.
import { HttpErreur, json, lireCorps, texte, adresseIp, codeAleatoire } from '../outils.js';
import { MAINTENANT } from '../db.js';
import { normaliserTel, limiter } from '../securite.js';
import { devis, pointValide, distanceKm, fraisAchat, parametres, chauffeursProches } from '../tarifs.js';
import { SELECT_COURSE, lireCourse, notifierNouvelleCourse, diffuserMaj } from '../courses-service.js';
import * as nangu from '../nangu.js';
import * as paiements from '../paiements.js';
import { envoyer } from '../push.js';
import { confirmerArriveeClient, devisAnnulation, annulerPayeeParClient } from '../versements.js';

const MAX_PAR_HEURE = 10;          // demandes par adresse IP
const MSG_DEJA_EN_COURS = "Vous avez déjà une commande en cours. Attendez qu'elle soit terminée, ou annulez-la, avant d'en passer une autre.";

export function enregistrer(r) {
  r.post('/api/courses/devis', async (req, c) => {
    const { depart, arrivee } = await lireCorps(req);
    if (!pointValide(depart) || !pointValide(arrivee)) throw new HttpErreur(400, 'Points invalides');
    const d = await devis(c, depart, arrivee);
    // chauffeurs libres autour du départ (sans course en cours) : temps d'arrivée affiché sur chaque choix
    const libres = (await c.db.query(
      `SELECT lat, lng, vehicule, position_maj FROM utilisateurs u WHERE role = 'livreur' AND actif = 1 AND disponible = 1 AND testeur = 0
       AND NOT EXISTS (SELECT 1 FROM courses co WHERE co.livreur_id = u.id AND co.statut IN ('acceptee', 'recuperee'))`
    )).rows;
    return json({ ...d, chauffeurs: chauffeursProches(depart, libres, await parametres(c.db)) });
  });

  // Accueil : chauffeurs libres autour du client (« Courses · à partir de 3 min »)
  r.get('/api/courses/chauffeurs-proches', async (req, c) => {
    const pt = { lat: Number(c.url.searchParams.get('lat')), lng: Number(c.url.searchParams.get('lng')) };
    if (!pointValide(pt)) throw new HttpErreur(400, 'Position invalide');
    const libres = (await c.db.query(
      `SELECT lat, lng, vehicule, position_maj FROM utilisateurs u WHERE role = 'livreur' AND actif = 1 AND disponible = 1 AND testeur = 0
       AND NOT EXISTS (SELECT 1 FROM courses co WHERE co.livreur_id = u.id AND co.statut IN ('acceptee', 'recuperee'))`
    )).rows;
    return json(chauffeursProches(pt, libres, await parametres(c.db)));
  });

  r.post('/api/courses', async (req, c) => {
    const b = await lireCorps(req);
    // commande de plats depuis le site d'un restaurant partenaire : le départ est le restaurant (pas ce qu'envoie le téléphone)
    let resto = null;
    if (b.restaurant) {
      resto = (await c.db.query('SELECT id, nom, adresse, lat, lng, commission_pct FROM restaurants WHERE code = $1 AND actif = 1', [texte(b.restaurant, 40)])).rows[0];
      if (!resto) throw new HttpErreur(400, 'Ce restaurant ne prend pas de commandes pour le moment');
      b.depart = { lat: Number(resto.lat), lng: Number(resto.lng) };
      b.depart_repere = resto.adresse ? `${resto.nom} · ${resto.adresse}` : resto.nom;
      b.service = 'livraison';
      b.type = 'achat';
    }
    const clientNom = texte(b.client_nom, 100);
    const clientTel = normaliserTel(b.client_tel);
    if (clientNom.length < 2) throw new HttpErreur(400, 'Indiquez votre nom');
    if (!clientTel) throw new HttpErreur(400, 'Votre numéro est invalide (ex : 77 123 45 67)');
    if (!pointValide(b.depart) || !pointValide(b.arrivee)) throw new HttpErreur(400, 'Placez le départ et l\'arrivée sur la carte');
    if (distanceKm(b.depart, b.arrivee) < 0.03) throw new HttpErreur(400, 'Le départ et l\'arrivée sont au même endroit');
    const departRepere = texte(b.depart_repere);
    const arriveeRepere = texte(b.arrivee_repere);
    // service : livraison d'un colis, ou trajet d'une personne (moto ou voiture)
    const service = b.service === 'trajet' ? 'trajet' : 'livraison';
    const vehicule = service === 'trajet' && ['voiture', 'confort'].includes(b.vehicule) ? b.vehicule : 'moto';
    const note = texte(b.description, 200);
    const description = service === 'trajet' ? `Trajet ${{ moto: 'à moto', voiture: 'Éco (voiture)', confort: 'Confort (voiture climatisée)' }[vehicule]}${note ? ' · ' + note : ''}` : texte(b.description, 500);
    if (!departRepere || !arriveeRepere) throw new HttpErreur(400, 'Indiquez un repère pour le départ et l\'arrivée');
    if (!description) throw new HttpErreur(400, 'Décrivez ce qu\'il faut livrer');

    const type = service === 'livraison' && b.type === 'achat' ? 'achat' : 'colis';
    const montantAchat = type === 'achat' ? Math.max(0, Math.round(Number(b.montant_achat) || 0)) : 0;
    let destTel = null;
    if (b.destinataire_tel) {
      destTel = normaliserTel(b.destinataire_tel);
      if (!destTel) throw new HttpErreur(400, 'Numéro du destinataire invalide');
    }

    // une seule commande à la fois par numéro : en attente, à payer, acceptée ou en route
    const enCours = await c.db.query(`SELECT id FROM courses WHERE client_tel = $1 AND statut IN ('attente_paiement', 'en_attente', 'acceptee', 'recuperee') LIMIT 1`, [clientTel]);
    if (enCours.rows.length) throw new HttpErreur(409, MSG_DEJA_EN_COURS);
    if (await limiter(c.db, 'cmd:' + adresseIp(req), MAX_PAR_HEURE, 3600 * 1000)) throw new HttpErreur(429, 'Trop de demandes. Réessayez dans une heure.');

    const paiement = ['wave', 'orange_money'].includes(b.paiement) ? b.paiement : 'especes';
    if (paiement !== 'especes' && !nangu.fournisseurs(c.env).includes(paiement)) {
      throw new HttpErreur(400, 'Ce moyen de paiement n\'est pas disponible. Choisissez les espèces.');
    }
    const enLigne = paiement !== 'especes';

    const d = await devis(c, b.depart, b.arrivee); // le prix est toujours recalculé côté serveur
    // restaurant partenaire : pas de frais d'achat pour le client (Yobalema prend sa commission sur les plats)
    const fAchat = type === 'achat' && !resto ? fraisAchat(montantAchat, await parametres(c.db)) : 0;
    const code = codeAleatoire(16);
    const ins = await c.db.query(
      `INSERT INTO courses (client_nom, client_tel, suivi_token, type, description, montant_achat,
         depart_lat, depart_lng, depart_repere, arrivee_lat, arrivee_lng, arrivee_repere,
         destinataire_nom, destinataire_tel, distance_km, prix, paiement, paiement_statut, statut, service, vehicule, frais_service, frais_achat)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING id`,
      [clientNom, clientTel, code, type, description, montantAchat,
        Number(b.depart.lat), Number(b.depart.lng), departRepere, Number(b.arrivee.lat), Number(b.arrivee.lng), arriveeRepere,
        texte(b.destinataire_nom, 100) || null, destTel, d.distance_km, (service !== 'trajet' ? d.prix : vehicule === 'confort' ? d.prix_confort : vehicule === 'voiture' ? d.prix_voiture : d.prix) + fAchat,
        // paiement en ligne : rien à payer tant qu'aucun livreur n'a accepté (le paiement est créé à l'acceptation)
        paiement, enLigne ? 'en_attente' : 'a_la_livraison', 'en_attente', service, vehicule, d.frais_service || 0, fAchat]
    );
    const id = ins.rows[0].id;
    if (resto) await c.db.query('UPDATE courses SET restaurant_id = $2, commission_resto = $3 WHERE id = $1', [id, resto.id, Math.round((montantAchat * (Number(resto.commission_pct) || 0)) / 100)]);
    const course = await lireCourse(c, id);
    // commande de restaurant : annoncée aux livreurs seulement quand le gérant l'a validée
    if (!resto) c.attendre(notifierNouvelleCourse(c, course).catch((e) => console.error('Notification :', e.message)));
    else c.io.to('admins').emit('courses:changement');
    return json({ ...course, suivi_token: code }, 201);
  });

  r.get('/api/courses/suivi/:code/paiement', async (req, c) => {
    const lire = async () => (await c.db.query(
      'SELECT id, statut, paiement, paiement_statut, nangu_id, montant_du, paiement_infos FROM courses WHERE suivi_token = $1',
      [c.params.code]
    )).rows[0];
    let x = await lire();
    if (!x) throw new HttpErreur(404, 'Course introuvable');
    if (x.paiement_statut === 'en_attente' && x.nangu_id) {
      await paiements.synchroniser(c, x.nangu_id); // secours au webhook
      x = await lire();
    }
    return json({ statut: x.statut, paiement: x.paiement, paiement_statut: x.paiement_statut, montant_du: x.montant_du, infos: x.paiement_infos });
  });

  r.get('/api/courses/suivi', async (req, c) => {
    const codes = String(c.url.searchParams.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 30);
    if (!codes.length) return json([]);
    const marques = codes.map((_, i) => '$' + (i + 1)).join(', ');
    const res = await c.db.query(
      SELECT_COURSE.replace('SELECT ', 'SELECT c.suivi_token, ') + ` WHERE c.suivi_token IN (${marques}) ORDER BY c.cree_le DESC`,
      codes
    );
    return json(res.rows);
  });

  // Annulation par le client : possible tant qu'il n'a rien payé (y compris quand un livreur attend son paiement).
  // Une course déjà payée ne s'annule plus ici : c'est l'admin qui rembourse.
  // Le client confirme son arrivée (ou la réception) : course payée en ligne → le chauffeur reçoit son versement
  // Le client dit avoir payé : on relit Nangu tout de suite, et on ne lui redemande plus de payer
  r.post('/api/courses/suivi/:code/j-ai-paye', async (req, c) => {
    const x = (await c.db.query('SELECT id, paiement, paiement_statut, nangu_id FROM courses WHERE suivi_token = $1', [c.params.code])).rows[0];
    if (!x) throw new HttpErreur(404, 'Course introuvable');
    if (x.paiement === 'especes' || x.paiement_statut !== 'en_attente') return json({ paiement_statut: x.paiement_statut });
    const premier = (await c.db.query(`UPDATE courses SET client_dit_paye_le = ${MAINTENANT} WHERE id = $1 AND client_dit_paye_le IS NULL RETURNING id`, [x.id])).rows[0];
    if (x.nangu_id) await paiements.synchroniser(c, x.nangu_id).catch(() => {});
    await diffuserMaj(c, x.id, { notifierClient: false });
    const y = (await c.db.query('SELECT paiement_statut, montant_du, prix FROM courses WHERE id = $1', [x.id])).rows[0];
    if (premier && y.paiement_statut !== 'paye') await paiements.alerterAdmins(c, 'Le client dit avoir payé', `Course n° ${x.id} : ${y.montant_du || y.prix} FCFA. Vérifiez Wave Business, puis validez le paiement dans l'admin.`, x.id);
    return json({ paiement_statut: y.paiement_statut });
  });

  r.post('/api/courses/suivi/:code/confirmer', async (req, c) => json(await confirmerArriveeClient(c, c.params.code)));

  // Ce que coûterait l'annulation d'une course payée (affiché au client avant qu'il confirme)
  r.get('/api/courses/suivi/:code/annulation', async (req, c) => { const { x, ...d } = await devisAnnulation(c, c.params.code); return json(d); });

  r.post('/api/courses/suivi/:code/annuler', async (req, c) => {
    const avant = (await c.db.query('SELECT id, statut, paiement, paiement_statut, livreur_id FROM courses WHERE suivi_token = $1', [c.params.code])).rows[0];
    if (!avant) throw new HttpErreur(404, 'Course introuvable');
    if (avant.paiement_statut === 'paye' && !['livree', 'annulee'].includes(avant.statut)) {
      // course payée : le client est remboursé moins les frais de paiement et le dédommagement du chauffeur
      const d = await annulerPayeeParClient(c, c.params.code);
      const course = await diffuserMaj(c, avant.id, { notifierClient: false });
      if (avant.livreur_id) {
        c.io.to('user:' + avant.livreur_id).emit('course:maj', course);
        c.attendre(envoyer(c, [avant.livreur_id], { titre: 'Course annulée', corps: d.indemnite ? `Le client a annulé. Vous recevez ${d.indemnite} FCFA pour votre déplacement.` : 'Le client a annulé. Vous êtes libre pour une autre course.', url: '/livreur.html' }).catch(() => {}));
      }
      return json({ ...course, annulation: d });
    }
    const res = await c.db.query(
      `UPDATE courses SET statut = 'annulee', annulee_le = ${MAINTENANT},
         paiement_statut = CASE WHEN paiement_statut = 'en_attente' THEN 'annule' ELSE paiement_statut END
       WHERE suivi_token = $1 AND paiement_statut <> 'paye'
         AND (statut IN ('en_attente', 'attente_paiement') OR (statut = 'acceptee' AND paiement <> 'especes'))
       RETURNING id, nangu_id, paiement_statut`,
      [c.params.code]
    );
    if (!res.rows.length) throw new HttpErreur(409, 'Cette course ne peut plus être annulée (déjà prise par un livreur)');
    const { id, nangu_id: nanguId, paiement_statut: etat } = res.rows[0];
    if (nanguId && etat === 'annule') c.attendre(nangu.annulerPaiement(c.env, nanguId).catch((e) => console.error('Annulation Nangu :', e.message)));
    const course = await diffuserMaj(c, id, { notifierClient: false });
    // le livreur qui attendait le paiement est libéré et prévenu
    if (avant.statut === 'acceptee' && avant.livreur_id) {
      c.io.to('user:' + avant.livreur_id).emit('course:maj', course);
      c.attendre(envoyer(c, [avant.livreur_id], { titre: 'Course annulée', corps: 'Le client a annulé avant de payer. Vous êtes libre pour une autre course.', url: '/livreur.html' }).catch(() => {}));
    }
    return json(course);
  });

  r.post('/api/courses/suivi/:code/noter', async (req, c) => {
    const note = Number((await lireCorps(req)).note);
    if (!Number.isInteger(note) || note < 1 || note > 5) throw new HttpErreur(400, 'Note entre 1 et 5');
    const res = await c.db.query(`UPDATE courses SET note = $2 WHERE suivi_token = $1 AND statut = 'livree' RETURNING id`, [c.params.code, note]);
    if (!res.rows.length) throw new HttpErreur(409, 'Seule une course livrée peut être notée');
    return json(await lireCourse(c, res.rows[0].id));
  });

  r.post('/api/courses/suivi/:code/push', async (req, c) => {
    const b = await lireCorps(req);
    const ab = b.abonnement;
    if (!ab || !ab.endpoint || !ab.keys) throw new HttpErreur(400, 'Abonnement invalide');
    // le destinataire d'un colis a sa propre place : il ne remplace pas les notifications du client
    const colonne = b.role === 'destinataire' ? 'abonnement_dest' : 'abonnement_push';
    const res = await c.db.query(`UPDATE courses SET ${colonne} = $2 WHERE suivi_token = $1 RETURNING id`, [c.params.code, ab]);
    if (!res.rows.length) throw new HttpErreur(404, 'Course introuvable');
    return json({ ok: true });
  });
}
