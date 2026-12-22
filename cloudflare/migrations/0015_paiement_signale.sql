-- Paiement fait mais pas encore reconnu par Nangu : le client ne doit pas payer deux fois.
ALTER TABLE courses ADD COLUMN client_dit_paye_le TEXT;  -- le client a touché « J'ai payé »
ALTER TABLE courses ADD COLUMN paiement_verif_le TEXT;   -- Nangu a reçu un paiement à vérifier (requires_review)
