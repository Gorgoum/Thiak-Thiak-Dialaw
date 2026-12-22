-- Versements Nangu (téléphone de caisse) : part des livreurs, plats des restaurants (commandes payées en ligne).
CREATE TABLE IF NOT EXISTS versements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nangu_id TEXT UNIQUE,                    -- po_… chez Nangu (NULL si la demande a échoué)
  type TEXT NOT NULL,                      -- 'livreur' ou 'restaurant'
  livreur_id INTEGER,
  restaurant_id INTEGER,
  course_id INTEGER,
  telephone TEXT NOT NULL,
  fournisseur TEXT NOT NULL,               -- 'wave' ou 'orange_money'
  montant INTEGER NOT NULL,                -- reçu par le bénéficiaire
  commission INTEGER,
  frais INTEGER,                           -- frais de l'opérateur (payés par la plateforme)
  statut TEXT NOT NULL DEFAULT 'pending',  -- pending, processing, succeeded, failed, requires_review, canceled, erreur
  erreur TEXT,
  reference TEXT NOT NULL UNIQUE,
  regle INTEGER NOT NULL DEFAULT 0,        -- versement à un livreur déjà inscrit comme règlement
  admin_id INTEGER,
  cree_le TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  maj_le TEXT
);
CREATE INDEX IF NOT EXISTS versements_course ON versements(course_id);
CREATE INDEX IF NOT EXISTS versements_livreur ON versements(livreur_id);
-- Remboursement demandé à Nangu (rfd_…)
ALTER TABLE courses ADD COLUMN remb_nangu_id TEXT;
ALTER TABLE courses ADD COLUMN remb_demande_le TEXT;
-- Numéro et opérateur sur lesquels Nangu verse au restaurant (par défaut : son téléphone, Wave)
ALTER TABLE restaurants ADD COLUMN versement_tel TEXT;
ALTER TABLE restaurants ADD COLUMN versement_fournisseur TEXT NOT NULL DEFAULT 'wave';
