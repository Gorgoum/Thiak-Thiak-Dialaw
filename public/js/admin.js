let filtre = '';

async function chargerStats() {
  const s = await api('GET', '/api/admin/stats');
  const tuiles = [
    [s.en_attente, 'en attente de livreur'],
    [s.en_cours, 'en cours de livraison'],
    [s.livrees_jour, 'livrées aujourd\'hui'],
    [fcfa(s.ca_jour), 'chiffre du jour'],
    [fcfa(s.gain_jour ?? s.commission_jour), 'gain de la plateforme aujourd\'hui (après frais Wave)'],
    [`${s.livreurs.disponibles} / ${s.livreurs.total}`, 'livreurs disponibles'],
    [s.livreurs.a_valider, 'livreurs à valider'],
    [s.note_moyenne ?? '–', 'note moyenne'],
  ];
  document.getElementById('stats').innerHTML = tuiles
    .map(([v, l]) => `<div class="stat"><div class="v">${esc(v)}</div><div class="l">${l}</div></div>`).join('');
}

let livreurs = []; // derniers livreurs chargés (pour les fenêtres « Modifier » et « Attribuer »)
let courses = new Map();

async function chargerLivreurs() {
  livreurs = await api('GET', '/api/admin/livreurs');
  document.getElementById('livreurs').innerHTML = `
    <tr><th>Nom</th><th>Actions</th><th>Téléphone</th><th>État</th><th>Livrées</th><th>Note</th></tr>
    ${livreurs.map((x) => `<tr>
      <td><b>${esc(x.nom)}</b>${x.testeur ? ' <span class="badge b-en_attente">Test</span>' : ''}<br><span class="meta">${ico(gamme(x.vehicule).icone, 'ic-sm')} ${gamme(x.vehicule).vehicule}${x.plaque ? ' · ' + esc(x.plaque) : ''}</span></td>
      <td class="actions-ligne">${x.actif
        ? `<button data-livreur="${x.id}" data-actif="0">${ico('power', 'ic-sm')} Désactiver</button>`
        : `<button class="jaune" data-livreur="${x.id}" data-actif="1">${ico('check', 'ic-sm')} Valider</button>`}
        <button data-modifier-livreur="${x.id}">${ico('settings', 'ic-sm')} Modifier</button>
        <button class="danger" data-supprimer-livreur="${x.id}" aria-label="Supprimer ${esc(x.nom)}">${ico('trash-2', 'ic-sm')}</button></td>
      <td>${lienTel(x.telephone)}</td>
      <td>${!x.actif ? '<span class="badge b-en_attente">À valider</span>' : x.disponible ? '<span class="badge b-livree">Disponible</span>' : '<span class="badge b-annulee">Hors ligne</span>'}</td>
      <td>${x.nb_livrees}</td>
      <td>${x.note_moyenne ?? '–'}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="vide">Aucun livreur inscrit.</td></tr>'}`;
}

async function chargerCourses() {
  const c = await api('GET', '/api/admin/courses' + (filtre ? '?statut=' + filtre : ''));
  courses = new Map(c.map((x) => [x.id, x]));
  const signales = c.filter((x) => x.paiement_statut === 'en_attente' && x.statut !== 'annulee' && (x.client_dit_paye_le || x.paiement_verif_le));
  const nbS = document.getElementById('nb-signales');
  if (nbS) { nbS.hidden = !signales.length; nbS.textContent = signales.length; }
  document.getElementById('paiements-signales').innerHTML = signales.length ? `<div class="card alerte-paiements">
      <h2>${ico('triangle-alert')} Paiement à vérifier (${signales.length})</h2>
      <p class="meta">Le client dit avoir payé mais Nangu ne l'a pas reconnu. Vérifiez dans Wave Business (ou Orange Money), puis validez : le chauffeur partira aussitôt.</p>
      ${signales.map((x) => `<div class="ligne-signale"><div><b>Course n° ${x.id}</b> · ${fcfa(x.montant_du || x.prix)} par ${x.paiement === 'orange_money' ? 'Orange Money' : 'Wave'} · ${esc(x.client_nom)} ${lienTel(x.client_tel)}<br><small class="meta">${x.client_dit_paye_le ? `Le client dit avoir payé le ${dateCourte(x.client_dit_paye_le)}` : 'Nangu : paiement reçu à vérifier'}${x.livreur_nom ? ` · chauffeur : ${esc(x.livreur_nom)}` : ''}</small></div>
        <button type="button" class="ok" data-gerer-course="${x.id}">${ico('check', 'ic-sm')} Vérifier et valider</button></div>`).join('')}
    </div>` : '';
  document.getElementById('courses').innerHTML = `
    <tr><th>#</th><th></th><th>Date</th><th>Statut</th><th>Trajet</th><th>Client</th><th>Livreur</th><th>Prix</th></tr>
    ${c.map((x) => `<tr class="ligne-cliquable" data-gerer-course="${x.id}">
      <td>${x.id}</td>
      <td><button data-gerer-course="${x.id}">${ico('settings', 'ic-sm')} Gérer</button></td>
      <td>${dateCourte(x.cree_le)}</td>
      <td>${badge(x.statut, x.service, x)}</td>
      <td><div class="trajet" style="margin:0"><div>${esc(x.depart_repere)}</div><div>${esc(x.arrivee_repere)}</div></div><span class="meta">${x.restaurant_nom ? `<span class="badge-resto">${ico('utensils', 'ic-sm')} ${esc(x.restaurant_nom)}</span> ` : ''}${ico(x.type === 'achat' ? 'shopping-bag' : 'package', 'ic-sm')} ${esc(x.description)}</span></td>
      <td>${esc(x.client_nom)}<br>${lienTel(x.client_tel)}</td>
      <td>${x.livreur_nom ? `${esc(x.livreur_nom)}<br>${lienTel(x.livreur_tel)}` : '–'}</td>
      <td class="prix-course">${fcfa(x.prix)}</td>
    </tr>`).join('') || '<tr><td colspan="8" class="vide">Aucune course.</td></tr>'}`;
}

// =========================================================================
// Argent des livreurs
// =========================================================================
let soldes = [];
const phraseSolde = (s) => (s > 0 ? `<span class="montant plus">À lui verser : ${fcfa(s)}</span>`
  : s < 0 ? `<span class="montant moins">Il doit reverser : ${fcfa(-s)}</span>` : '<span class="meta">Soldé</span>');

async function chargerSoldes() {
  soldes = await api('GET', '/api/admin/soldes');
  const aVerser = soldes.filter((l) => l.solde > 0).reduce((t, l) => t + l.solde, 0);
  const aRecevoir = soldes.filter((l) => l.solde < 0).reduce((t, l) => t - l.solde, 0);
  document.getElementById('resume-argent').innerHTML = `
    <div class="stat"><div class="v">${fcfa(aVerser)}</div><div class="l">à verser aux livreurs</div></div>
    <div class="stat"><div class="v">${fcfa(aRecevoir)}</div><div class="l">à recevoir des livreurs</div></div>`;
  const visibles = soldes.filter((l) => l.solde || l.nb_mouvements);
  document.getElementById('soldes').innerHTML = `
    <tr><th>Livreur</th><th>Solde et actions</th><th>Dernier règlement</th></tr>
    ${visibles.map((l) => `<tr>
      <td><b>${esc(l.nom)}</b><br>${lienTel(l.telephone)}</td>
      <td>${phraseSolde(l.solde)}
        <div class="actions-ligne" style="margin-top:8px">
          ${l.solde > 0 ? `<button class="jaune" data-verser="${l.id}">${ico('send', 'ic-sm')} Verser par Nangu</button>` : ''}
          ${l.solde ? `<button class="${l.solde > 0 ? '' : 'ok'}" data-regler="${l.id}">${ico('banknote', 'ic-sm')} ${l.solde > 0 ? 'Réglé à la main' : 'Régler'}</button>` : ''}
          <button data-historique="${l.id}">${ico('history', 'ic-sm')} Historique</button></div></td>
      <td>${l.dernier_reglement ? dateCourte(l.dernier_reglement) : '–'}</td>
    </tr>`).join('') || '<tr><td colspan="3" class="vide">Aucune course livrée pour l\'instant.</td></tr>'}`;
}

/** Versements Nangu récents (livreurs et restaurants), avec relance d'un versement raté à un restaurant. */
const ETATS_VERSEMENT = { pending: 'À faire', processing: 'En cours', succeeded: 'Versé', failed: 'Pas parti', requires_review: 'À vérifier', canceled: 'Annulé', erreur: 'Refusé par Nangu' };
async function chargerVersements() {
  let l;
  try { l = await api('GET', '/api/admin/versements'); } catch { return; }
  document.getElementById('versements').innerHTML = l.length ? `
    <tr><th>Date</th><th>Pour</th><th>Montant</th><th>Moyen</th><th>État</th><th></th></tr>
    ${l.map((v) => `<tr>
      <td>${dateCourte(v.cree_le)}</td>
      <td>${v.type === 'livreur' ? `Livreur : <b>${esc(v.livreur_nom || '')}</b>${v.course_id ? `<br><small class="meta">course n° ${v.course_id}${v.commission ? ` · commission ${fcfa(v.commission)}` : ''}</small>` : ''}` : `Restaurant : <b>${esc(v.restaurant_nom || '')}</b><br><small class="meta">commande n° ${v.course_id}${v.commission ? ` · commission ${fcfa(v.commission)}` : ''}</small>`}</td>
      <td><b>${fcfa(v.montant)}</b>${v.frais ? `<br><small class="meta">frais ${fcfa(v.frais)}</small>` : ''}</td>
      <td>${v.fournisseur === 'wave' ? 'Wave' : 'Orange Money'}<br>${lienTel(v.telephone)}</td>
      <td><span class="badge ${v.statut === 'succeeded' ? 'b-livree' : ['failed', 'erreur', 'canceled'].includes(v.statut) ? 'b-annulee' : 'b-en_attente'}">${ETATS_VERSEMENT[v.statut] || v.statut}</span>${v.erreur ? `<br><small class="meta">${esc(v.erreur)}</small>` : ''}</td>
      <td>${v.course_id && ['failed', 'erreur', 'canceled'].includes(v.statut) ? `<button data-relancer-versement="${v.course_id}" data-type="${v.type}">${ico('refresh-cw', 'ic-sm')} Relancer</button>` : ''}</td>
    </tr>`).join('')}` : '<tr><td class="vide">Aucun versement pour le moment.</td></tr>';
}
document.getElementById('versements').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-relancer-versement]');
  if (!b) return;
  b.disabled = true;
  try { await api('POST', `/api/admin/versements/${b.dataset.type || 'restaurant'}/${b.dataset.relancerVersement}/relancer`); toast('Versement relancé'); } catch (err) { toast(err.message, true); }
  chargerVersements();
});
function fenetreVersement(l) {
  ouvrirFenetre(`Verser à ${l.nom} par Nangu`, `
    <div class="solde solde-plus" style="margin-bottom:14px"><small>La plateforme lui doit</small><b>${fcfa(l.solde)}</b>
      <span>Le téléphone de caisse Nangu envoie ce montant au ${esc(telAffiche(l.telephone))}. Quand l'opérateur confirme, le règlement s'enregistre tout seul.</span></div>
    <label>Par<select name="fournisseur"><option value="orange_money">Orange Money (#144#)</option><option value="wave">Wave (#2171#)</option></select></label>`,
  async (d) => {
    await api('POST', `/api/admin/livreurs/${l.id}/verser`, d);
    toast(`Versement de ${fcfa(l.solde)} demandé au téléphone de caisse.`);
    chargerVersements();
  }, 'Verser');
}

function fenetreReglement(l) {
  const paie = l.solde > 0;
  ouvrirFenetre(`Régler avec ${l.nom}`, `
    <div class="solde ${paie ? 'solde-plus' : 'solde-moins'}" style="margin-bottom:14px">
      <small>${paie ? 'La plateforme lui doit' : 'Il doit à la plateforme'}</small><b>${fcfa(Math.abs(l.solde))}</b>
      <span>${paie ? 'Envoyez-lui ce montant par Wave, puis enregistrez le règlement ici.' : 'Quand il vous a envoyé ce montant par Wave, enregistrez le règlement ici.'}</span></div>
    ${champ(paie ? 'Montant versé (FCFA)' : 'Montant reçu (FCFA)', 'montant', Math.abs(l.solde), `required type="number" min="1" max="${Math.abs(l.solde)}" step="1"`)}
    ${champ('Référence de la transaction Wave (facultatif)', 'reference', '', 'maxlength="80" autocomplete="off"')}`,
  async (d) => {
    const r = await api('POST', `/api/admin/livreurs/${l.id}/reglements`, d);
    toast(`Règlement enregistré. Nouveau solde : ${r.solde ? fcfa(Math.abs(r.solde)) : '0 FCFA'}`);
    chargerSoldes();
  }, 'Enregistrer le règlement');
}

async function fenetreHistorique(l) {
  const m = await api('GET', `/api/admin/livreurs/${l.id}/mouvements`);
  ouvrirFenetre(`Comptes de ${l.nom}`, `
    <p style="margin:0 0 12px">${phraseSolde(l.solde)}</p>
    ${m.length ? `<ul class="mouvements">${m.map((x) => `
      <li><span>${esc(x.libelle)}<small>${dateCourte(x.cree_le)}${x.reference ? ` · réf. ${esc(x.reference)}` : ''}${x.admin_nom ? ` · par ${esc(x.admin_nom)}` : ''}</small></span>
        <b class="${x.montant >= 0 ? 'plus' : 'moins'}">${x.montant >= 0 ? '+' : '−'}${fcfa(Math.abs(x.montant))}</b></li>`).join('')}</ul>
      <p class="aide">« + » : la plateforme le doit au livreur. « − » : le livreur le doit à la plateforme.</p>` : '<p class="vide">Aucun mouvement.</p>'}`, null);
}

document.getElementById('soldes').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const l = soldes.find((x) => x.id === Number(b.dataset.verser || b.dataset.regler || b.dataset.historique));
  if (!l) return;
  if (b.dataset.verser) fenetreVersement(l);
  else if (b.dataset.regler) fenetreReglement(l);
  else fenetreHistorique(l).catch((err) => toast(err.message, true));
});

document.getElementById('mois-export').value = new Date().toISOString().slice(0, 7);
document.getElementById('btn-export').onclick = async () => {
  const mois = document.getElementById('mois-export').value;
  try {
    const r = await fetch(`/api/admin/mouvements.csv?mois=${encodeURIComponent(mois)}`, { headers: { Authorization: 'Bearer ' + Stock.get(CLE_TOKEN()) } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).erreur || 'Export impossible');
    const lien = document.createElement('a');
    lien.href = URL.createObjectURL(await r.blob());
    lien.download = `yobalema-argent-${mois}.csv`;
    lien.click();
    setTimeout(() => URL.revokeObjectURL(lien.href), 2000);
  } catch (err) { toast(err.message, true); }
};

async function chargerAdmins() {
  const l = await api('GET', '/api/admin/admins');
  document.getElementById('admins').innerHTML = `
    <tr><th>Nom</th><th>Téléphone</th><th>Actions</th></tr>
    ${l.map((x) => `<tr>
      <td>${esc(x.nom)}${x.moi ? ' <span class="badge b-livree">Vous</span>' : ''}</td>
      <td>${lienTel(x.telephone)}</td>
      <td class="actions-ligne">
        <button data-modifier-admin="${x.id}" data-nom="${esc(x.nom)}" data-tel="${esc(x.telephone)}">${ico('settings', 'ic-sm')} Modifier</button>
        ${x.moi ? '' : `<button class="danger" data-supprimer-admin="${x.id}" aria-label="Supprimer ${esc(x.nom)}">${ico('trash-2', 'ic-sm')}</button>`}</td>
    </tr>`).join('')}`;
}

// ---------- Restaurants partenaires ----------
let restaurants = [];
async function chargerRestaurants() {
  restaurants = await api('GET', '/api/admin/restaurants');
  document.getElementById('restaurants').innerHTML = restaurants.length ? `
    <tr><th>Restaurant</th><th>Téléphone</th><th>Code du site</th><th>Commission</th><th>Commandes</th><th>État</th><th>Actions</th></tr>
    ${restaurants.map((r) => `<tr>
      <td><b>${esc(r.nom)}</b>${r.adresse ? `<br><small class="meta">${esc(r.adresse)}</small>` : ''}</td>
      <td>${lienTel(r.telephone)}</td>
      <td><code>${esc(r.code)}</code></td>
      <td>${Number(r.commission_pct ?? 10)} %</td>
      <td>${Number(r.nb_commandes) || 0}</td>
      <td>${r.actif ? '<span class="badge b-livree">Actif</span>' : '<span class="badge b-annulee">Désactivé</span>'}</td>
      <td class="actions-ligne"><button data-commandes-resto="${r.id}">${ico('list', 'ic-sm')} Commandes</button><button data-cle-resto="${r.id}">${ico('shield-check', 'ic-sm')} Clé de liaison</button><button data-modifier-resto="${r.id}">${ico('settings', 'ic-sm')} Modifier</button></td>
    </tr>`).join('')}` : '<tr><td class="meta">Aucun restaurant pour le moment.</td></tr>';
}
/** Commandes d'un restaurant sur un mois : qui a commandé, quoi, combien, et la commission de Yobalema. */
async function fenetreCommandesResto(r, mois = new Date().toISOString().slice(0, 7)) {
  ouvrirFenetre(`Commandes · ${r.nom}`, `<p class="vide">${ico('loader-circle', 'tourne')} Chargement…</p>`, null);
  document.getElementById('fenetre').classList.add('fenetre-large'); // tableau large
  try {
    const d = await api('GET', `/api/admin/restaurants/${r.id}/commandes?mois=${mois}`);
    const b = d.bilan;
    document.getElementById('fenetre-corps').innerHTML = `
      <label>Mois<input type="month" id="mois-commandes-resto" value="${mois}"></label>
      <div class="stats">
        <div class="stat"><div class="v">${b.nb}</div><div class="l">commandes</div></div>
        <div class="stat"><div class="v">${b.livrees}</div><div class="l">livrées</div></div>
        <div class="stat"><div class="v">${fcfa(b.ventes)}</div><div class="l">ventes du restaurant</div></div>
        <div class="stat"><div class="v">${fcfa(b.commission)}</div><div class="l">commission Yobalema</div></div>
      </div>
      <div class="defile"><table class="tableau">
        <tr><th>#</th><th>Date</th><th>Client</th><th>Plats</th><th>Montant</th><th>Commission</th><th>Paiement</th><th>Statut</th><th>Livreur</th></tr>
        ${d.lignes.map((x) => `<tr>
          <td>${x.id}</td>
          <td>${dateCourte(x.cree_le)}</td>
          <td>${esc(x.client_nom)}<br>${lienTel(x.client_tel)}</td>
          <td>${esc(x.description)}</td>
          <td>${fcfa(x.montant_achat)}</td>
          <td>${fcfa(x.commission_resto || 0)}</td>
          <td>${x.paiement === 'especes' ? 'Espèces' : x.paiement === 'wave' ? 'Wave' : 'Orange Money'}${x.paiement !== 'especes' ? ` · ${x.paiement_statut === 'paye' ? 'payé' : 'non payé'}` : ''}</td>
          <td>${badge(x.statut, x.service)}</td>
          <td>${x.livreur_nom ? esc(x.livreur_nom) : '–'}</td>
        </tr>`).join('') || '<tr><td colspan="9" class="vide">Aucune commande ce mois-ci.</td></tr>'}
      </table></div>
      <p class="meta">Ventes et commission : commandes livrées seulement.${b.annulees ? ` ${b.annulees} commande${b.annulees > 1 ? 's' : ''} annulée${b.annulees > 1 ? 's' : ''}.` : ''}</p>`;
    document.getElementById('mois-commandes-resto').onchange = (e) => fenetreCommandesResto(r, e.target.value);
  } catch (err) { document.getElementById('fenetre-corps').innerHTML = `<p class="vide">${esc(err.message)}</p>`; }
}

function fenetreRestaurant(r = null) {
  const x = r || {};
  const contenu = `
    ${champ('Nom du restaurant', 'nom', x.nom, 'required maxlength="80" autocomplete="off"')}
    ${r ? '' : champ('Code du site (lettres minuscules et tirets, ex : oumy-djiamil)', 'code', '', 'required pattern="[a-z0-9-]{3,40}" autocomplete="off"')}
    ${champ('Téléphone (connexion)', 'telephone', x.telephone, 'required type="tel" inputmode="tel" placeholder="77 123 45 67"')}
    ${champ(r ? 'Nouveau code PIN (laisser vide pour ne pas changer)' : 'Code PIN (4 chiffres)', 'pin', '', `${r ? '' : 'required'} inputmode="numeric" pattern="\\d{4}" maxlength="4" autocomplete="new-password"`)}
    ${champ('Site du restaurant (menu en ligne, ouvert depuis la tuile Food)', 'site', x.site, 'type="url" placeholder="https://…" autocomplete="off"')}
    <div class="grille-2">
      ${champ('Numéro de versement (Nangu)', 'versement_tel', x.versement_tel || '', 'type="tel" inputmode="tel" placeholder="vide : son téléphone"')}
      <label>Versé par<select name="versement_fournisseur"><option value="wave" ${x.versement_fournisseur !== 'orange_money' ? 'selected' : ''}>Wave</option><option value="orange_money" ${x.versement_fournisseur === 'orange_money' ? 'selected' : ''}>Orange Money</option></select></label>
    </div>
    ${champ('Commission Yobalema sur les plats (%)', 'commission_pct', x.commission_pct ?? 10, 'type="number" min="0" max="50" step="1" inputmode="numeric"')}
    ${champ('Adresse (repère connu)', 'adresse', x.adresse, 'maxlength="160" placeholder="Face à la mosquée de Yène Kao"')}
    <div class="grille-2">
      ${champ('Latitude', 'lat', x.lat, 'required inputmode="decimal" placeholder="14.6391"')}
      ${champ('Longitude', 'lng', x.lng, 'required inputmode="decimal" placeholder="-17.1734"')}
    </div>
    <p class="meta">Position exacte du restaurant : le livreur vient y chercher les plats.</p>
    <label class="case"><input type="checkbox" name="actif" ${!r || r.actif ? 'checked' : ''}> Compte actif (reçoit les commandes)</label>`;
  ouvrirFenetre(r ? `Modifier ${r.nom}` : 'Ajouter un restaurant', contenu, async (d) => {
    const corps = { ...d, lat: Number(String(d.lat).replace(',', '.')), lng: Number(String(d.lng).replace(',', '.')), actif: d.actif === 'on', commission_pct: Number(d.commission_pct) };
    if (!corps.pin) delete corps.pin;
    if (r) await api('PUT', `/api/admin/restaurants/${r.id}`, corps);
    else await api('POST', '/api/admin/restaurants', corps);
    toast(r ? 'Restaurant enregistré' : `${d.nom} ajouté. Donnez-lui son numéro et son code PIN pour se connecter sur /restaurant.html.`);
    chargerRestaurants();
  }, r ? 'Enregistrer' : 'Ajouter');
}

// =========================================================================
// Fenêtre de modification
// =========================================================================
const fenetre = document.getElementById('fenetre');
let surEnregistrer = null;

/** Ouvre la fenêtre : titre, contenu HTML, action du bouton Enregistrer (null = pas de bouton). */
function ouvrirFenetre(titre, contenu, enregistrer, libelle = 'Enregistrer') {
  document.getElementById('fenetre').classList.remove('fenetre-large');
  document.getElementById('fenetre-titre').textContent = titre;
  document.getElementById('fenetre-corps').innerHTML = contenu;
  const ok = document.getElementById('fenetre-ok');
  ok.hidden = !enregistrer;
  ok.textContent = libelle;
  surEnregistrer = enregistrer;
  fenetre.showModal();
  const premier = fenetre.querySelector('.fenetre-corps input, .fenetre-corps select');
  if (premier) premier.focus();
}
const fermerFenetre = () => fenetre.close();
fenetre.addEventListener('click', (e) => {
  if (e.target === fenetre || e.target.closest('[data-fermer-fenetre]')) fermerFenetre();
});
document.getElementById('fenetre-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!surEnregistrer) return;
  const d = Object.fromEntries(new FormData(e.target));
  const ok = document.getElementById('fenetre-ok');
  ok.disabled = true;
  try {
    await surEnregistrer(d);
    fermerFenetre();
  } catch (err) { toast(err.message, true); } finally { ok.disabled = false; }
});

const champ = (label, nom, valeur = '', attrs = '') => `<label>${label}<input name="${nom}" value="${esc(valeur ?? '')}" ${attrs}></label>`;
const champsCompte = (u = {}) => `
  ${champ('Nom complet', 'nom', u.nom, 'required maxlength="100" autocomplete="off"')}
  ${champ('Téléphone', 'telephone', u.telephone, 'required type="tel" inputmode="tel" placeholder="77 123 45 67"')}
  ${champ(u.id ? 'Nouveau code PIN (laisser vide pour ne pas changer)' : 'Code PIN (4 chiffres)', 'pin', '',
    `${u.id ? '' : 'required'} inputmode="numeric" pattern="\\d{4}" maxlength="4" autocomplete="new-password"`)}`;

function fenetreCompte(role, u = null) {
  const qui = role === 'admin' ? 'administrateur' : 'livreur';
  const route = role === 'admin' ? '/api/admin/admins' : '/api/admin/livreurs';
  // chauffeur / livreur : son véhicule (il ne reçoit que les trajets de son type de véhicule)
  const v = u || {};
  const champsVehicule = role === 'admin' ? '' : `
    <label>Véhicule<select name="vehicule">
      <option value="moto" ${!enVoiture(v.vehicule) ? 'selected' : ''}>Moto (Jakarta)</option>
      <option value="voiture" ${v.vehicule === 'voiture' ? 'selected' : ''}>Voiture Éco (taxi / clando)</option>
      <option value="confort" ${v.vehicule === 'confort' ? 'selected' : ''}>Voiture Confort (climatisée)</option>
    </select></label>
    <div class="grille-2">
      ${champ('Plaque d\'immatriculation', 'plaque', v.plaque, 'maxlength="20" autocomplete="off" placeholder="DK-1234-AB"')}
      ${champ('Modèle et couleur', 'modele', v.modele, 'maxlength="40" autocomplete="off" placeholder="Ex : TVS bleue"')}
    </div>
    <label class="case"><input type="checkbox" name="testeur" ${v.testeur ? 'checked' : ''}> Compte de test : voit toutes les courses, à n'importe quelle distance (jamais montré aux clients)</label>`;
  ouvrirFenetre(u ? `Modifier le ${qui}` : `Ajouter un ${qui}`, champsCompte(u || {}) + champsVehicule, async (d) => {
    if (u) await api('PUT', `${route}/${u.id}`, d);
    else await api('POST', route, d);
    toast(u ? 'Modifications enregistrées' : `${d.nom} ajouté. Donnez-lui son numéro et son code PIN pour se connecter.`);
    toutCharger();
  }, u ? 'Enregistrer' : 'Ajouter');
}

// ---------- Gérer une course ----------
function fenetreCourse(x) {
  const enCours = ['acceptee', 'recuperee'].includes(x.statut);
  const finie = ['livree', 'annulee'].includes(x.statut);
  const libres = livreurs.filter((l) => l.actif);
  const actions = [];
  if (['en_attente', 'acceptee'].includes(x.statut) && libres.length) {
    actions.push(`<div class="ligne-action">
      <select id="choix-livreur" aria-label="Livreur">${libres.map((l) => `<option value="${l.id}" ${l.id === x.livreur_id ? 'selected' : ''}>${esc(l.nom)}${l.disponible ? ' · disponible' : ''}</option>`).join('')}</select>
      <button type="button" data-action="attribuer">${ico('bike', 'ic-sm')} ${x.livreur_id ? 'Changer de livreur' : 'Attribuer'}</button></div>`);
  }
  if (enCours) {
    actions.push(`<button type="button" data-action="liberer">${ico('undo-2', 'ic-sm')} Remettre en attente (retirer le livreur)</button>`);
    actions.push(`<button type="button" class="ok" data-action="terminer">${ico('circle-check', 'ic-sm')} Marquer comme livrée</button>`);
  }
  // Paiement en ligne pas encore confirmé : vérifier chez Nangu ou valider à la main
  const enLigne = x.paiement !== 'especes';
  const moyen = x.paiement === 'wave' ? 'Wave' : 'Orange Money';
  const etatsPaiement = { paye: 'payé', en_attente: 'en attente', expire: 'expiré', annule: 'annulé', a_la_livraison: 'à la livraison' };
  const blocPaiement = enLigne ? `
    <div class="bloc-paiement ${x.paiement_statut === 'paye' ? 'paye' : ''}">
      <div><b>${ico(x.paiement_statut === 'paye' ? 'circle-check' : 'wallet', 'ic-sm')} Paiement ${moyen} : ${etatsPaiement[x.paiement_statut] || x.paiement_statut}</b>
        <small>${fcfa(x.montant_du || x.prix)}${x.paye_le ? ` · reçu le ${dateCourte(x.paye_le)}` : ''}</small>
        ${x.paiement_statut !== 'paye' && x.client_dit_paye_le ? `<small class="signale">${ico('triangle-alert', 'ic-sm')} Le client dit avoir payé le ${dateCourte(x.client_dit_paye_le)} : vérifiez Wave Business, puis validez.</small>` : ''}
        ${x.paiement_statut !== 'paye' && x.paiement_verif_le ? `<small class="signale">${ico('triangle-alert', 'ic-sm')} Nangu a reçu un paiement à vérifier : tranchez dans la console Nangu ou validez ici.</small>` : ''}</div>
      ${x.paiement_statut === 'paye' ? '' : `
        <button type="button" data-action="rapprocher">${ico('refresh-cw', 'ic-sm')} Vérifier auprès de Nangu</button>
        <button type="button" class="ok" data-action="valider-paiement">${ico('check', 'ic-sm')} Valider le paiement manuellement</button>`}
    </div>` : '';
  // Course payée en ligne et pas livrée : annuler, rembourser dans Wave Business, prévenir le client
  const montantPaye = x.montant_du || x.prix;
  const telClient = String(x.client_tel || '').replace(/\D/g, '').slice(-9);
  const trajetX = x.service === 'trajet';
  const excuse = `Nous sommes désolés : aucun${trajetX ? 'e voiture n\'est disponible' : ' livreur n\'est disponible'} pour le moment, votre ${trajetX ? 'course' : 'livraison'} est annulée. Votre paiement de ${fcfa(montantPaye)} vous a été remboursé par ${moyen}. Merci de votre compréhension. Yobalema Yène`;
  const aRembourser = enLigne && x.paiement_statut === 'paye' && !x.rembourse_le && x.statut !== 'livree';
  const rembEnCours = !x.rembourse_le && x.remb_nangu_id;
  const blocRemboursement = x.rembourse_le
    ? `<div class="bloc-paiement paye"><div><b>${ico('circle-check', 'ic-sm')} Remboursé : ${fcfa(x.rembourse_montant)} par ${moyen}</b><small>le ${dateCourte(x.rembourse_le)}${x.rembourse_ref ? ` · réf. ${esc(x.rembourse_ref)}` : ''}</small></div></div>`
    : rembEnCours ? `<div class="bloc-paiement"><div><b>${ico('clock', 'ic-sm')} Remboursement demandé à Nangu</b><small>le ${dateCourte(x.remb_demande_le)} · à faire dans ${moyen} Business (bouton « Rembourser » du paiement). La course se mettra à jour toute seule.</small></div></div>`
    : aRembourser ? `
    <div class="bloc-remboursement">
      <b>${ico('undo-2', 'ic-sm')} Rembourser le client${x.statut === 'annulee' ? '' : ' et annuler la course'}</b>
      <div class="ligne-action" style="margin:8px 0 4px"><button type="button" class="ok" data-action="rembourser-nangu">${ico('undo-2', 'ic-sm')} Rembourser par Nangu (recommandé)</button></div>
      <p class="meta" style="margin:0 0 10px">Nangu crée la demande : faites-la ensuite dans ${moyen} Business. Quand c'est fait, la course passe toute seule en « remboursée » et le client est prévenu. Sinon, à la main :</p>
      <ol>
        <li>Dans <b>${moyen} Business</b>, envoyez <b>${fcfa(montantPaye)}</b> au <b>${telClient ? telAffiche(telClient) : 'client'}</b> (${esc(x.client_nom || '')}).</li>
        <li>Prévenez le client (le message part aussi en notification sur son téléphone).</li>
        <li>Confirmez ici : la course est annulée et notée remboursée.</li>
      </ol>
      <label class="champ">Message au client<textarea id="message-excuse" rows="4" maxlength="500">${esc(excuse)}</textarea></label>
      <label class="champ">Référence ${moyen} du remboursement (facultatif)<input id="ref-remboursement" maxlength="80" placeholder="ex. T_AB12CD34"></label>
      <div class="ligne-action">
        <a class="bouton whatsapp" id="wa-excuse" target="_blank" rel="noopener" href="https://wa.me/${telClient ? '221' + telClient : ''}?text=${encodeURIComponent(excuse)}">${ico('message-circle', 'ic-sm')} Envoyer par WhatsApp</a>
        <button type="button" class="ok" data-action="rembourser">${ico('check', 'ic-sm')} C'est remboursé</button>
      </div>
    </div>` : '';
  if (!finie && !aRembourser) actions.push(`<button type="button" class="danger" data-action="annuler">${ico('circle-x', 'ic-sm')} Annuler la course</button>`);
  if (!finie && aRembourser) actions.push(`<button type="button" class="danger" data-action="annuler">${ico('circle-x', 'ic-sm')} Annuler sans rembourser maintenant</button>`);
  if (!enCours) actions.push(`<button type="button" class="danger" data-action="supprimer">${ico('trash-2', 'ic-sm')} Supprimer définitivement</button>`);

  ouvrirFenetre(`Course n° ${x.id}`, `
    <p class="meta" style="margin:0 0 12px">${badge(x.statut, x.service)} · ${dateCourte(x.cree_le)} · ${Number(x.distance_km).toLocaleString('fr-FR')} km
      ${enLigne ? '' : ' · espèces à la livraison'}</p>
    <div class="actions-course">${blocPaiement}${blocRemboursement}${actions.join('')}</div>
    <h3 class="sous-titre-fenetre">Modifier les informations</h3>
    ${champ('Départ', 'depart_repere', x.depart_repere, 'required maxlength="300"')}
    ${champ('Arrivée', 'arrivee_repere', x.arrivee_repere, 'required maxlength="300"')}
    ${champ('À livrer', 'description', x.description, 'required maxlength="500"')}
    ${champ('Prix (FCFA)', 'prix', x.prix, 'required type="number" min="0" step="50"')}
    <div class="grille-2">
      ${champ('Nom du client', 'client_nom', x.client_nom, 'maxlength="100"')}
      ${champ('Téléphone du client', 'client_tel', x.client_tel, 'required type="tel"')}
      ${champ('Nom du destinataire', 'destinataire_nom', x.destinataire_nom, 'maxlength="100"')}
      ${champ('Téléphone du destinataire', 'destinataire_tel', x.destinataire_tel, 'type="tel"')}
    </div>`, async (d) => {
    await api('PUT', `/api/admin/courses/${x.id}`, d);
    toast('Course modifiée');
    toutCharger();
  });

  const zoneMessage = document.getElementById('message-excuse');
  if (zoneMessage) zoneMessage.addEventListener('input', () => {
    const tel = String(x.client_tel || '').replace(/\D/g, '').slice(-9);
    document.getElementById('wa-excuse').href = `https://wa.me/${tel ? '221' + tel : ''}?text=${encodeURIComponent(zoneMessage.value)}`;
  });
  document.querySelector('#fenetre-corps .actions-course').onclick = async (e) => {
    const b = e.target.closest('[data-action]');
    if (!b) return;
    const a = b.dataset.action;
    const questions = {
      liberer: 'Retirer le livreur et proposer de nouveau cette course aux autres livreurs ?',
      terminer: 'Marquer cette course comme livrée ?',
      annuler: `Annuler la course n° ${x.id} ? Le client recevra un message d'excuse.`,
      'rembourser-nangu': `Demander à Nangu le remboursement de ${fcfa(x.montant_du || x.prix)} au client ?\n\nVous le ferez ensuite dans ${x.paiement === 'orange_money' ? 'Orange Money' : 'Wave'} Business. La course est annulée et le client prévenu.`,
      rembourser: `Avez-vous bien envoyé ${fcfa(x.montant_du || x.prix)} au client dans ${x.paiement === 'orange_money' ? 'Orange Money' : 'Wave'} Business ?\n\nLa course sera annulée, notée remboursée, et le client prévenu.`,
      supprimer: `Supprimer définitivement la course n° ${x.id} ? Elle disparaîtra aussi des statistiques.`,
    };
    if (questions[a] && !confirm(questions[a])) return;
    let reference = '';
    if (a === 'valider-paiement') {
      reference = prompt(`Valider à la main le paiement ${moyen} de ${fcfa(x.montant_du || x.prix)} ?\n\nFaites-le seulement si vous avez vu l'argent arriver sur le compte ${moyen}. La course sera proposée aux livreurs.\n\nRéférence de la transaction (facultatif) :`, '');
      if (reference === null) return; // « Annuler » : rien n'est fait
    }
    b.disabled = true;
    try {
      if (a === 'rapprocher') {
        const r = await api('POST', `/api/admin/courses/${x.id}/rapprocher`);
        const lisible = { succeeded: 'payé', pending: 'pas encore payé', processing: 'en cours de traitement', expired: 'expiré', canceled: 'annulé' }[r.statut_nangu] || r.statut_nangu;
        toast(`Nangu indique : ${lisible}.${r.change ? ' La course est mise à jour.' : ''}`, r.statut_nangu !== 'succeeded');
        fermerFenetre();
        toutCharger();
        return;
      }
      if (a === 'rembourser-nangu') {
        await api('POST', `/api/admin/courses/${x.id}/rembourser-nangu`, { motif: 'Commande annulée' });
        toast(`Remboursement demandé à Nangu : faites-le dans ${moyen} Business. La course se mettra à jour toute seule.`);
      } else if (a === 'rembourser') {
        await api('POST', `/api/admin/courses/${x.id}/rembourser`, {
          reference: document.getElementById('ref-remboursement').value,
          message: document.getElementById('message-excuse').value,
        });
        toast('Remboursement enregistré. Le client est prévenu.');
      } else if (a === 'valider-paiement') {
        await api('POST', `/api/admin/courses/${x.id}/valider-paiement`, { reference });
        toast('Paiement validé. La course est proposée aux livreurs.');
      } else if (a === 'attribuer') {
        await api('POST', `/api/admin/courses/${x.id}/attribuer`, { livreur_id: Number(document.getElementById('choix-livreur').value) });
        toast('Course attribuée : le livreur est prévenu');
      } else if (a === 'supprimer') {
        await api('DELETE', `/api/admin/courses/${x.id}`);
        toast('Course supprimée');
      } else {
        const r = await api('POST', `/api/admin/courses/${x.id}/${a}`);
        toast({ liberer: 'Course remise en attente', terminer: 'Course marquée livrée', annuler: 'Course annulée' }[a]);
        if (r && r.a_rembourser) toast('Cette course était déjà payée en ligne : pensez à rembourser le client.', true);
      }
      fermerFenetre();
      toutCharger();
    } catch (err) { toast(err.message, true); b.disabled = false; }
  };
}

async function chargerParams() {
  const p = await api('GET', '/api/admin/parametres');
  const f = document.getElementById('f-params');
  for (const [k, v] of Object.entries(p)) if (f[k]) f[k].value = v;
}

// ---------- Ce que gagne la plateforme : une ligne par course terminée ----------
const NOMS_PAIEMENT = { wave: 'Wave', orange_money: 'Orange Money', especes: 'Espèces' };
document.getElementById('mois-transactions').value = new Date().toISOString().slice(0, 7);
async function chargerTransactions() {
  const mois = document.getElementById('mois-transactions').value;
  const t = await api('GET', '/api/admin/transactions?mois=' + encodeURIComponent(mois));
  const s = t.totaux;
  document.getElementById('totaux-transactions').innerHTML = [
    [fcfa(s.encaisse), `payé par les clients (${s.nb} course${s.nb > 1 ? 's' : ''})`],
    [fcfa(s.frais_paiement), 'frais Wave / Orange Money'],
    [fcfa(s.part_livreurs), 'part des chauffeurs'],
    [fcfa(s.gain_plateforme), 'gain de la plateforme'],
  ].map(([v, l], i) => `<div class="stat ${i === 3 ? 'stat-gain' : ''}"><div class="v">${esc(v)}</div><div class="l">${l}</div></div>`).join('');
  document.getElementById('transactions').innerHTML = t.lignes.length ? `
    <tr><th>Date</th><th>Course</th><th>Chauffeur</th><th>Paiement</th><th class="nombre">Payé client</th><th class="nombre">Frais Wave / OM</th><th class="nombre">Chauffeur</th><th class="nombre">Plateforme</th></tr>
    ${t.lignes.map((x) => `<tr>
      <td>${dateCourte(x.cree_le)}</td>
      <td>n° ${x.course_id ?? '–'}<br><span class="meta">${x.service === 'trajet' ? ('Trajet ' + gamme(x.vehicule).nom) : x.type === 'achat' ? 'Achats' : 'Colis'}</span></td>
      <td>${esc(x.livreur)}</td>
      <td>${NOMS_PAIEMENT[x.paiement] || esc(x.paiement || '')}</td>
      <td class="nombre">${fcfa(x.prix)}</td>
      <td class="nombre">${x.frais_paiement ? '−' + fcfa(x.frais_paiement) : '–'}</td>
      <td class="nombre">${fcfa(x.part_livreur)}</td>
      <td class="nombre"><b>${fcfa(x.gain_plateforme)}</b><br><span class="meta">${fcfa(x.commission)} commission${x.frais_plateforme ? ` + ${fcfa(x.frais_plateforme)} frais` : ''}</span></td>
    </tr>`).join('')}` : '<tr><td class="vide">Aucune course terminée ce mois-ci.</td></tr>';
}
document.getElementById('mois-transactions').addEventListener('change', () => chargerTransactions().catch((e) => toast(e.message, true)));

const toutCharger = () => Promise.all([chargerStats(), chargerLivreurs(), chargerRestaurants(), chargerCourses(), chargerAdmins(), chargerSoldes(), chargerVersements(), chargerTransactions()]).catch((e) => toast(e.message, true));

document.getElementById('livreurs').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  try {
    if (b.dataset.livreur) {
      await api('POST', `/api/admin/livreurs/${b.dataset.livreur}/activer`, { actif: b.dataset.actif === '1' });
      toast(b.dataset.actif === '1' ? 'Livreur validé' : 'Livreur désactivé');
    } else if (b.dataset.modifierLivreur) {
      fenetreCompte('livreur', livreurs.find((l) => l.id === Number(b.dataset.modifierLivreur)));
      return;
    } else if (b.dataset.supprimerLivreur) {
      const l = livreurs.find((x) => x.id === Number(b.dataset.supprimerLivreur));
      if (!confirm(`Supprimer définitivement ${l.nom} ?\n\nSes anciennes courses restent, sans nom de livreur. Pour garder l'historique, préférez « Désactiver ».`)) return;
      await api('DELETE', `/api/admin/livreurs/${l.id}`);
      toast('Livreur supprimé');
    } else return;
    toutCharger();
  } catch (err) { toast(err.message, true); }
});
document.getElementById('ajout-livreur').onclick = () => fenetreCompte('livreur');
document.getElementById('ajout-admin').onclick = () => fenetreCompte('admin');
document.getElementById('ajout-restaurant').onclick = () => fenetreRestaurant();
document.getElementById('restaurants').addEventListener('click', (e) => {
  const b = e.target.closest('[data-modifier-resto]');
  if (b) fenetreRestaurant(restaurants.find((r) => r.id === Number(b.dataset.modifierResto)));
  const cle = e.target.closest('[data-cle-resto]');
  if (cle) {
    const r = restaurants.find((x) => x.id === Number(cle.dataset.cleResto));
    if (!confirm(`Créer une nouvelle clé de liaison pour ${r.nom} ? L'ancienne ne marchera plus : il faudra mettre la nouvelle dans le site du restaurant.`)) return;
    api('POST', `/api/admin/restaurants/${r.id}/cle`).then((d) => ouvrirFenetre(`Clé de liaison · ${r.nom}`,
      `<p>Copiez cette clé dans le site du restaurant (secret <b>YOBALEMA_CLE</b>). Elle ne sera <b>plus jamais affichée</b>.</p><p><code style="word-break:break-all;font-size:1rem">${esc(d.cle)}</code></p>`, null)).catch((err) => toast(err.message, true));
    return;
  }
  const cmd = e.target.closest('[data-commandes-resto]');
  if (cmd) fenetreCommandesResto(restaurants.find((r) => r.id === Number(cmd.dataset.commandesResto)));
});

// la liste des courses (rubrique Courses) et le bandeau « Paiement à vérifier » (Accueil) ouvrent la même fenêtre
['courses', 'paiements-signales'].forEach((id) => document.getElementById(id).addEventListener('click', (e) => {
  if (e.target.closest('a')) return; // un toucher sur un numéro lance l'appel, sans ouvrir la fenêtre
  const b = e.target.closest('[data-gerer-course]');
  const x = b && courses.get(Number(b.dataset.gererCourse));
  if (x) fenetreCourse(x);
}));

document.getElementById('admins').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  try {
    if (b.dataset.modifierAdmin) {
      fenetreCompte('admin', { id: Number(b.dataset.modifierAdmin), nom: b.dataset.nom, telephone: b.dataset.tel });
      return;
    }
    if (b.dataset.supprimerAdmin) {
      if (!confirm('Retirer cet administrateur ? Il ne pourra plus se connecter.')) return;
      await api('DELETE', `/api/admin/admins/${b.dataset.supprimerAdmin}`);
      toast('Administrateur retiré');
      chargerAdmins();
    }
  } catch (err) { toast(err.message, true); }
});

document.getElementById('filtres').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  filtre = b.dataset.statut;
  document.querySelectorAll('#filtres button').forEach((x) => x.classList.toggle('actif', x === b));
  chargerCourses().catch((err) => toast(err.message, true));
});

document.getElementById('f-params').onsubmit = async (e) => {
  e.preventDefault();
  const d = Object.fromEntries(new FormData(e.target));
  try {
    await api('PUT', '/api/admin/parametres', d);
    toast('Réglages enregistrés');
  } catch (err) { toast(err.message, true); }
};

// ---------- Lieux ----------
let carteLieux;
let pointLieu = null;

async function chargerLieuxAdmin() {
  const lieux = (await chargerLieux(true)).filter((l) => l.source === 'admin' || l.source === 'livraison');
  document.getElementById('lieux-admin').innerHTML = `
    <tr><th>Nom</th><th>Catégorie</th><th></th></tr>
    ${lieux.map((l) => `<tr>
      <td><a href="#" data-aller="${l.lat},${l.lng}">${esc(l.nom)}</a></td>
      <td>${ico(ICONES[l.categorie] || 'map-pin', 'ic-sm')} ${esc(NOMS_CATEGORIES[l.categorie] || l.categorie)}</td>
      <td class="actions-ligne">
        <button data-modifier-lieu="${l.id}" data-nom="${esc(l.nom)}" data-cat="${esc(l.categorie)}">${ico('settings', 'ic-sm')} Modifier</button>
        <button class="danger" data-supprimer-lieu="${l.id}" aria-label="Supprimer ${esc(l.nom)}">${ico('trash-2', 'ic-sm')}</button></td>
    </tr>`).join('') || '<tr><td colspan="3" class="vide">Aucun lieu ajouté pour l\'instant.</td></tr>'}`;
}

const optionsCategories = (choisie) => Object.entries(NOMS_CATEGORIES)
  .map(([v, n]) => `<option value="${v}" ${v === choisie ? 'selected' : ''}>${esc(n)}</option>`).join('');

async function chargerLieuxProposes() {
  const liste = await api('GET', '/api/admin/lieux-proposes');
  const nb = document.getElementById('nb-proposes');
  nb.hidden = !liste.length;
  nb.textContent = liste.length;
  document.getElementById('lieux-proposes').innerHTML = `
    <tr><th>Nom proposé</th><th>Catégorie</th><th>Livraisons</th><th></th></tr>
    ${liste.map((l) => `<tr data-id="${l.id}">
      <td style="min-width:200px"><input value="${esc(l.nom)}" data-nom aria-label="Nom du lieu" style="margin:0"></td>
      <td style="min-width:150px"><select data-cat aria-label="Catégorie" style="margin:0">${optionsCategories(l.categorie)}</select></td>
      <td>${l.vu_fois}</td>
      <td style="white-space:nowrap">
        <button data-voir="${l.lat},${l.lng}" title="Voir sur la carte">${ico('map-pin', 'ic-sm')}</button>
        <button class="ok" data-valider="${l.id}">${ico('check', 'ic-sm')} Valider</button>
        <button class="danger" data-refuser="${l.id}">${ico('x', 'ic-sm')}</button>
      </td>
    </tr>`).join('') || '<tr><td colspan="4" class="vide">Aucun lieu en attente. Ils apparaissent après chaque livraison terminée.</td></tr>'}`;
}

function initLieux() {
  const c = creerCarte('map');
  carteLieux = c.carte;
  carteLieux.on('click', (e) => {
    if (pointLieu) pointLieu.setLatLng(e.latlng);
    else pointLieu = L.marker(e.latlng, { draggable: true }).addTo(carteLieux);
    document.querySelector('#f-lieu [name=nom]').focus();
  });
  brancherRecherche(document.getElementById('recherche'), document.getElementById('suggestions'), (l) => carteLieux.flyTo([l.lat, l.lng], ZOOM_LIEU));
  brancherPleinEcran(document.getElementById('plein-ecran'), document.getElementById('bloc-carte'), carteLieux);

  document.getElementById('f-lieu').onsubmit = async (e) => {
    e.preventDefault();
    if (!pointLieu) return toast('Touchez d\'abord la carte à l\'endroit du lieu', true);
    const d = Object.fromEntries(new FormData(e.target));
    const { lat, lng } = pointLieu.getLatLng();
    try {
      await api('POST', '/api/admin/lieux', { ...d, lat, lng });
      toast(`« ${d.nom} » ajouté`);
      e.target.nom.value = '';
      pointLieu.remove();
      pointLieu = null;
      await c.rafraichir(true);
      chargerLieuxAdmin();
    } catch (err) { toast(err.message, true); }
  };

  document.getElementById('lieux-admin').addEventListener('click', async (e) => {
    const aller = e.target.closest('[data-aller]');
    if (aller) {
      e.preventDefault();
      const [lat, lng] = aller.dataset.aller.split(',').map(Number);
      carteLieux.flyTo([lat, lng], ZOOM_LIEU);
      document.getElementById('bloc-carte').scrollIntoView({ behavior: 'smooth' });
      return;
    }
    const m = e.target.closest('[data-modifier-lieu]');
    if (m) {
      ouvrirFenetre('Modifier le lieu', `
        ${champ('Nom du lieu', 'nom', m.dataset.nom, 'required maxlength="120"')}
        <label>Catégorie<select name="categorie">${optionsCategories(m.dataset.cat)}</select></label>`, async (d) => {
        await api('PUT', `/api/admin/lieux/${m.dataset.modifierLieu}`, d);
        toast('Lieu modifié');
        await c.rafraichir(true);
        chargerLieuxAdmin();
      });
      return;
    }
    const b = e.target.closest('[data-supprimer-lieu]');
    if (!b || !confirm('Supprimer ce lieu ?')) return;
    try {
      await api('DELETE', `/api/admin/lieux/${b.dataset.supprimerLieu}`);
      await c.rafraichir(true);
      chargerLieuxAdmin();
    } catch (err) { toast(err.message, true); }
  });
  chargerLieuxAdmin().catch(() => {});

  document.getElementById('lieux-proposes').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const ligne = b.closest('tr');
    try {
      if (b.dataset.voir) {
        const [lat, lng] = b.dataset.voir.split(',').map(Number);
        carteLieux.flyTo([lat, lng], 18);
        L.popup().setLatLng([lat, lng]).setContent(esc(ligne.querySelector('[data-nom]').value)).openOn(carteLieux);
        document.getElementById('bloc-carte').scrollIntoView({ behavior: 'smooth' });
        return;
      }
      if (b.dataset.valider) {
        await api('POST', `/api/admin/lieux/${b.dataset.valider}/valider`, {
          nom: ligne.querySelector('[data-nom]').value,
          categorie: ligne.querySelector('[data-cat]').value,
        });
        toast('Lieu validé : il apparaît maintenant dans la recherche');
      } else if (b.dataset.refuser) {
        await api('DELETE', `/api/admin/lieux/${b.dataset.refuser}`);
        toast('Proposition refusée');
      } else return;
      await c.rafraichir(true);
      chargerLieuxProposes();
      chargerLieuxAdmin();
    } catch (err) { toast(err.message, true); }
  });
  chargerLieuxProposes().catch(() => {});
}

// ---------- Console : une rubrique à la fois (menu à gauche, adresse #rubrique) ----------
const TEXTES_RUBRIQUES = {
  accueil: ['Accueil', 'L\'activité du jour et les paiements à vérifier.'],
  courses: ['Courses', 'Toutes les commandes : suivre, attribuer, valider un paiement, rembourser.'],
  chauffeurs: ['Chauffeurs', 'Comptes des chauffeurs et livreurs, leur véhicule et leur disponibilité.'],
  restaurants: ['Restaurants', 'Restaurants partenaires, leurs commandes et leur clé de liaison.'],
  argent: ['Argent et versements', 'Ce que la plateforme doit à chaque chauffeur, et les versements faits par Nangu.'],
  gains: ['Gains de la plateforme', 'Pour chaque course : payé par le client, frais Wave / Orange Money, part du chauffeur, gain.'],
  lieux: ['Lieux de Yène', 'Quartiers et repères proposés dans la recherche des clients.'],
  equipe: ['Équipe', 'Les administrateurs de Yobalema.'],
  reglages: ['Tarifs et réglages', 'Prix, commission, frais et zone de service.'],
};
function afficherRubrique() {
  const id = TEXTES_RUBRIQUES[location.hash.slice(1)] ? location.hash.slice(1) : 'accueil';
  document.querySelectorAll('.rubrique').forEach((r) => { r.hidden = r.dataset.rubrique !== id; });
  document.querySelectorAll('[data-lien-rubrique]').forEach((a) => a.classList.toggle('actif', a.dataset.lienRubrique === id));
  const [titre, sous] = TEXTES_RUBRIQUES[id];
  document.getElementById('titre-rubrique').textContent = titre;
  document.getElementById('sous-titre-rubrique').textContent = sous;
  // la carte des lieux était cachée : elle doit recalculer sa taille
  if (id === 'lieux' && carteLieux) setTimeout(() => carteLieux.invalidateSize(), 50);
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', afficherRubrique);

function demarrer() {
  document.body.classList.add('en-console');
  document.getElementById('entete-auth').hidden = true;
  afficherRubrique();
  document.getElementById('auth').hidden = true;
  document.getElementById('app').hidden = false;
  const cloche = document.getElementById('btn-notif-admin');
  if (cloche) { cloche.hidden = false; brancherBoutonNotif(cloche); }
  initLieux();
  document.getElementById('deco').hidden = false;
  document.getElementById('deco').onclick = deconnexion;
  toutCharger();
  chargerParams().catch(() => {});
  const socket = connecterTempsReel();
  socket.on('courses:changement', toutCharger);
  socket.on('paiement:signale', (a) => { toast(`${a.titre} : ${a.corps}`); try { const ac = new AudioContext(); const o = ac.createOscillator(); o.frequency.value = 880; o.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.4); } catch { /* pas de son */ } toutCharger(); });
  socket.on('livreurs:changement', toutCharger);
  socket.on('lieux:proposes', () => chargerLieuxProposes().catch(() => {}));
}

// nouvelle version en ligne : rechargement seulement si aucune fenêtre de modification n'est ouverte
surveillerMiseAJour(() => !document.getElementById('fenetre').open);

(async () => {
  const u = await sessionExistante();
  if (u) demarrer();
  else ecranAuth(document.getElementById('auth'), { inscription: false, titre: 'Espace administrateur' }, demarrer);
})();
