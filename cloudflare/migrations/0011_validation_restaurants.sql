-- Validation des commandes par le gérant du restaurant, et clé de liaison du site du restaurant avec Yobalema.
ALTER TABLE restaurants ADD COLUMN cle_hash TEXT;       -- empreinte SHA-256 de la clé de liaison (la clé n'est jamais gardée)
ALTER TABLE courses ADD COLUMN resto_valide_le TEXT;    -- le gérant a validé : la commande part aux livreurs
ALTER TABLE courses ADD COLUMN resto_refuse_le TEXT;    -- le gérant a refusé (ou n'a pas répondu à temps)
ALTER TABLE courses ADD COLUMN resto_motif TEXT;        -- raison du refus, montrée au client
CREATE INDEX IF NOT EXISTS restaurants_cle ON restaurants(cle_hash);
