-- Schéma Thiak Thiak Dialaw (idempotent : peut être relancé sans risque)

CREATE TABLE IF NOT EXISTS utilisateurs (
  id            SERIAL PRIMARY KEY,
  nom           TEXT NOT NULL,
  telephone     TEXT NOT NULL UNIQUE,          -- 9 chiffres, ex : 771234567
  pin_hash      TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('livreur', 'admin')), -- les clients n'ont pas de compte
  actif         BOOLEAN NOT NULL DEFAULT TRUE, -- un livreur doit être validé par l'admin
  disponible    BOOLEAN NOT NULL DEFAULT FALSE,
  lat           DOUBLE PRECISION,
  lng           DOUBLE PRECISION,
  position_maj  TIMESTAMPTZ,
  cree_le       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS abonnements_push (
  id              SERIAL PRIMARY KEY,
  utilisateur_id  INT NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
  endpoint        TEXT NOT NULL UNIQUE,
  abonnement      JSONB NOT NULL,
  cree_le         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS courses (
  id                SERIAL PRIMARY KEY,
  client_nom        TEXT NOT NULL,                -- le client commande sans compte
  client_tel        TEXT NOT NULL,
  suivi_token       TEXT NOT NULL UNIQUE,         -- code secret pour suivre / annuler / noter
  abonnement_push   JSONB,                        -- notifications du client (facultatif)
  livreur_id        INT REFERENCES utilisateurs(id),
  type              TEXT NOT NULL DEFAULT 'colis' CHECK (type IN ('colis', 'achat')),
  description       TEXT NOT NULL,
  montant_achat     INT NOT NULL DEFAULT 0,     -- pour "acheter pour moi" : remboursé au livreur
  depart_lat        DOUBLE PRECISION NOT NULL,
  depart_lng        DOUBLE PRECISION NOT NULL,
  depart_repere     TEXT NOT NULL,
  arrivee_lat       DOUBLE PRECISION NOT NULL,
  arrivee_lng       DOUBLE PRECISION NOT NULL,
  arrivee_repere    TEXT NOT NULL,
  destinataire_nom  TEXT,
  destinataire_tel  TEXT,
  distance_km       NUMERIC(6, 2) NOT NULL,
  prix              INT NOT NULL,               -- FCFA
  -- Moyen de paiement : espèces à la livraison, ou en ligne avec Nangu (Wave / Orange Money)
  paiement          TEXT NOT NULL DEFAULT 'especes' CHECK (paiement IN ('especes', 'wave', 'orange_money')),
  paiement_statut   TEXT NOT NULL DEFAULT 'a_la_livraison'
                    CHECK (paiement_statut IN ('a_la_livraison', 'en_attente', 'paye', 'expire', 'annule')),
  nangu_id          TEXT UNIQUE,                  -- identifiant pay_… chez Nangu
  montant_du        INT,                          -- montant exact à payer (amount_due de Nangu)
  paiement_infos    JSONB,                        -- lien Wave, QR code, code marchand Orange…
  paye_le           TIMESTAMPTZ,
  -- attente_paiement : payée en ligne mais pas encore confirmée ; les livreurs ne la voient pas
  statut            TEXT NOT NULL DEFAULT 'en_attente'
                    CHECK (statut IN ('attente_paiement', 'en_attente', 'acceptee', 'recuperee', 'livree', 'annulee')),
  note              SMALLINT CHECK (note BETWEEN 1 AND 5),
  cree_le           TIMESTAMPTZ NOT NULL DEFAULT now(),
  acceptee_le       TIMESTAMPTZ,
  recuperee_le      TIMESTAMPTZ,
  livree_le         TIMESTAMPTZ,
  annulee_le        TIMESTAMPTZ
);

-- Événements Nangu déjà traités (un webhook peut arriver deux fois)
CREATE TABLE IF NOT EXISTS evenements_nangu (
  id        TEXT PRIMARY KEY,
  type      TEXT NOT NULL,
  recu_le   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_courses_statut  ON courses(statut);
CREATE INDEX IF NOT EXISTS idx_courses_client  ON courses(client_tel);
CREATE INDEX IF NOT EXISTS idx_courses_livreur ON courses(livreur_id);
-- Un livreur ne peut avoir qu'une seule course en cours à la fois
CREATE UNIQUE INDEX IF NOT EXISTS un_livreur_course_active
  ON courses(livreur_id) WHERE statut IN ('acceptee', 'recuperee');

CREATE TABLE IF NOT EXISTS parametres (
  cle     TEXT PRIMARY KEY,
  valeur  TEXT NOT NULL
);

INSERT INTO parametres (cle, valeur) VALUES
  ('prix_base', '300'),       -- FCFA, prise en charge
  ('prix_km', '150'),         -- FCFA par km
  ('prix_min', '500'),        -- FCFA, prix minimum d'une course
  ('facteur_route', '1.3'),   -- distance à vol d'oiseau × facteur ≈ distance par la route
  ('commission_pct', '10'),   -- % gardé par la plateforme
  ('rayon_km', '10'),         -- rayon de notification des livreurs autour du départ
  ('zone_km', '15')           -- zone de service : départ et arrivée à moins de X km du centre de Yène
ON CONFLICT (cle) DO NOTHING;

-- Lieux recherchables sur la carte.
-- Sources : OpenStreetMap, Overture Maps, ajout de l'admin, ou appris d'une livraison réussie.
-- Un lieu appris d'une livraison n'est visible qu'après validation de l'admin (vie privée).
CREATE TABLE IF NOT EXISTS lieux (
  id         SERIAL PRIMARY KEY,
  nom        TEXT NOT NULL,
  categorie  TEXT NOT NULL DEFAULT 'autre'
             CHECK (categorie IN ('village', 'quartier', 'rue', 'culte', 'ecole', 'sante', 'marche', 'commerce', 'autre')),
  lat        DOUBLE PRECISION NOT NULL,
  lng        DOUBLE PRECISION NOT NULL,
  source     TEXT NOT NULL DEFAULT 'admin' CHECK (source IN ('osm', 'overture', 'admin', 'livraison')),
  osm_id     TEXT UNIQUE,              -- identifiant externe (osm/… ou overture/…)
  valide     BOOLEAN NOT NULL DEFAULT TRUE,
  vu_fois    INT NOT NULL DEFAULT 1,   -- nombre de livraisons qui ont confirmé ce lieu
  cree_le    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Demandes de position : le client envoie un lien au destinataire, qui renvoie sa position GPS
CREATE TABLE IF NOT EXISTS demandes_position (
  code       TEXT PRIMARY KEY,
  demandeur  TEXT,                 -- prénom affiché au destinataire
  lat        DOUBLE PRECISION,
  lng        DOUBLE PRECISION,
  precision_m INT,
  cree_le    TIMESTAMPTZ NOT NULL DEFAULT now(),
  recue_le   TIMESTAMPTZ
);

-- Argent entre livreurs et plateforme : registre de mouvements, un solde par livreur.
-- montant > 0 : la plateforme doit cet argent au livreur (sa part d'une course payée en ligne)
-- montant < 0 : le livreur doit cet argent à la plateforme (commission d'une course en espèces)
CREATE TABLE IF NOT EXISTS mouvements (
  id          SERIAL PRIMARY KEY,
  livreur_id  INT NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
  course_id   INT REFERENCES courses(id) ON DELETE SET NULL,
  type        TEXT NOT NULL CHECK (type IN ('course', 'reglement', 'ajustement')),
  montant     INT NOT NULL,
  prix        INT,
  commission  INT,
  paiement    TEXT,
  libelle     TEXT NOT NULL,
  reference   TEXT,               -- référence Wave / Orange Money d'un règlement
  admin_id    INT,                -- admin qui a enregistré le règlement
  cree_le     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mouvements_livreur ON mouvements(livreur_id);
-- une course n'est inscrite qu'une fois au registre
CREATE UNIQUE INDEX IF NOT EXISTS un_mouvement_course ON mouvements(course_id) WHERE type = 'course';

-- Au-delà de ce montant dû à la plateforme, le livreur ne peut plus accepter de course (0 = pas de plafond)
INSERT INTO parametres (cle, valeur) VALUES ('plafond_dette', '5000') ON CONFLICT (cle) DO NOTHING;

-- Transport de personnes (comme un service de VTC) en plus des livraisons de colis.
-- service : 'livraison' (colis) ou 'trajet' (passager) ; vehicule : 'moto' ou 'voiture'.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS service TEXT NOT NULL DEFAULT 'livraison';
ALTER TABLE courses ADD COLUMN IF NOT EXISTS vehicule TEXT NOT NULL DEFAULT 'moto';
ALTER TABLE courses ADD COLUMN IF NOT EXISTS arrive_le TIMESTAMPTZ;   -- chauffeur arrivé au point de départ
-- véhicule du chauffeur / livreur (renseigné par l'admin)
ALTER TABLE utilisateurs ADD COLUMN IF NOT EXISTS vehicule TEXT NOT NULL DEFAULT 'moto';
ALTER TABLE utilisateurs ADD COLUMN IF NOT EXISTS plaque TEXT;
ALTER TABLE utilisateurs ADD COLUMN IF NOT EXISTS modele TEXT;
-- prix d'un trajet en voiture = prix moto × ce coefficient
INSERT INTO parametres (cle, valeur) VALUES ('coef_voiture', '2') ON CONFLICT (cle) DO NOTHING;

-- Frais gardés par la plateforme et partage de chaque course.
-- prix (courses) = ce que paie le client = prix de la course + frais de service + frais d'achat.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS frais_service INTEGER NOT NULL DEFAULT 0;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS frais_achat INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mouvements ADD COLUMN IF NOT EXISTS frais_plateforme INTEGER;
ALTER TABLE mouvements ADD COLUMN IF NOT EXISTS frais_paiement INTEGER;
ALTER TABLE mouvements ADD COLUMN IF NOT EXISTS part_livreur INTEGER;
ALTER TABLE mouvements ADD COLUMN IF NOT EXISTS gain_plateforme INTEGER;
INSERT INTO parametres (cle, valeur) VALUES ('frais_service', '100') ON CONFLICT (cle) DO NOTHING;
INSERT INTO parametres (cle, valeur) VALUES ('frais_achat_pct', '5') ON CONFLICT (cle) DO NOTHING;
INSERT INTO parametres (cle, valeur) VALUES ('frais_achat_min', '200') ON CONFLICT (cle) DO NOTHING;
INSERT INTO parametres (cle, valeur) VALUES ('frais_wave_pct', '1') ON CONFLICT (cle) DO NOTHING;
INSERT INTO parametres (cle, valeur) VALUES ('frais_om_pct', '1') ON CONFLICT (cle) DO NOTHING;

-- Remboursement d'une course payée en ligne puis annulée (fait à la main dans Wave Business / Orange Money).
ALTER TABLE courses ADD COLUMN IF NOT EXISTS rembourse_le TIMESTAMPTZ;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS rembourse_montant INTEGER;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS rembourse_ref TEXT;

-- Le destinataire d'un colis peut recevoir ses propres notifications (sans prendre la place du client).
ALTER TABLE courses ADD COLUMN IF NOT EXISTS abonnement_dest JSONB;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS dest_prevenu_le TIMESTAMPTZ;

-- Restaurants partenaires : ils reçoivent dans Yobalema les commandes passées depuis leur site
-- et signalent quand les plats sont prêts (compte à part des livreurs : téléphone + PIN).
CREATE TABLE IF NOT EXISTS restaurants (
  id         SERIAL PRIMARY KEY,
  code       TEXT NOT NULL UNIQUE,
  nom        TEXT NOT NULL,
  telephone  TEXT NOT NULL UNIQUE,
  pin_hash   TEXT NOT NULL,
  lat        DOUBLE PRECISION NOT NULL,
  lng        DOUBLE PRECISION NOT NULL,
  adresse    TEXT,
  actif      BOOLEAN NOT NULL DEFAULT TRUE,
  cree_le    TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE courses ADD COLUMN IF NOT EXISTS restaurant_id INTEGER;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS plats_prets_le TIMESTAMPTZ;
-- Adresse du site du restaurant (menu en ligne) : la tuile « Food » de l accueil y mène.
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS site TEXT;

-- Commission de Yobalema sur les plats des restaurants partenaires (en %), et son montant figé sur chaque commande.
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS commission_pct INTEGER NOT NULL DEFAULT 10;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS commission_resto INTEGER NOT NULL DEFAULT 0;

-- Validation des commandes par le gérant, et clé de liaison du site du restaurant avec Yobalema.
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS cle_hash TEXT;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS resto_valide_le TIMESTAMPTZ;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS resto_refuse_le TIMESTAMPTZ;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS resto_motif TEXT;

-- Versements Nangu (téléphone de caisse) : part des livreurs, plats des restaurants (commandes payées en ligne).
CREATE TABLE IF NOT EXISTS versements (
  id            SERIAL PRIMARY KEY,
  nangu_id      TEXT UNIQUE,
  type          TEXT NOT NULL,
  livreur_id    INTEGER,
  restaurant_id INTEGER,
  course_id     INTEGER,
  telephone     TEXT NOT NULL,
  fournisseur   TEXT NOT NULL,
  montant       INTEGER NOT NULL,
  commission    INTEGER,
  frais         INTEGER,
  statut        TEXT NOT NULL DEFAULT 'pending',
  erreur        TEXT,
  reference     TEXT NOT NULL UNIQUE,
  regle         BOOLEAN NOT NULL DEFAULT FALSE,
  admin_id      INTEGER,
  cree_le       TIMESTAMPTZ NOT NULL DEFAULT now(),
  maj_le        TIMESTAMPTZ
);
-- Remboursement demandé à Nangu (rfd_…), et numéro de versement des restaurants
ALTER TABLE courses ADD COLUMN IF NOT EXISTS remb_nangu_id TEXT;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS remb_demande_le TIMESTAMPTZ;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS versement_tel TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS versement_fournisseur TEXT NOT NULL DEFAULT 'wave';

-- Compte de test : voit et accepte toutes les courses de sa gamme, à n'importe quelle distance.
ALTER TABLE utilisateurs ADD COLUMN IF NOT EXISTS testeur BOOLEAN NOT NULL DEFAULT FALSE;

-- Le client confirme son arrivée : le chauffeur payé en ligne reçoit alors son versement Nangu.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS client_confirme_le TIMESTAMPTZ;
UPDATE courses SET client_confirme_le = coalesce(livree_le, cree_le) WHERE statut = 'livree' AND client_confirme_le IS NULL AND coalesce(livree_le, cree_le) < '2026-12-23';

-- Paiement fait mais pas encore reconnu par Nangu : le client ne doit pas payer deux fois.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS client_dit_paye_le TIMESTAMPTZ;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS paiement_verif_le TIMESTAMPTZ;

-- Annulation par le client d'une course payée : frais de paiement + dédommagement du chauffeur retenus.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS frais_annulation INTEGER;
INSERT INTO parametres (cle, valeur) VALUES ('indemnite_annulation', '200') ON CONFLICT (cle) DO NOTHING;
