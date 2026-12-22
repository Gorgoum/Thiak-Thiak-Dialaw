-- Compte de test : voit et accepte toutes les courses de sa gamme, à n'importe quelle distance (essais depuis Dakar…).
ALTER TABLE utilisateurs ADD COLUMN testeur INTEGER NOT NULL DEFAULT 0;
