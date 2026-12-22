-- Le client confirme son arrivée (ou la réception) : le chauffeur payé en ligne reçoit alors son versement Nangu.
ALTER TABLE courses ADD COLUMN client_confirme_le TEXT;
-- Courses déjà terminées avant ce changement : réglées à l'ancienne, pas de versement automatique.
UPDATE courses SET client_confirme_le = coalesce(livree_le, cree_le) WHERE statut = 'livree';
