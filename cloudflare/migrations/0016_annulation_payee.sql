-- Annulation par le client d'une course payée : il supporte les frais de paiement et le dédommagement du chauffeur.
ALTER TABLE courses ADD COLUMN frais_annulation INTEGER;  -- retenu sur le remboursement
INSERT INTO parametres (cle, valeur) VALUES ('indemnite_annulation', '200') ON CONFLICT (cle) DO NOTHING;
