-- De zoekindex vanzelf bijhouden (OA-ADR-007): welke stand van elk object in
-- de index staat (het volgnummer van de laatste gebeurtenis bij het
-- indexeren), en welke index het was. Wijkt een object af, of is de index
-- nieuw of leeg (eerste keer aan, een verloren volume), dan werkt de worker
-- het op de achtergrond bij. Alleen de worker (beheerverbinding) gebruikt dit.

ALTER TABLE objecten ADD COLUMN IF NOT EXISTS geindexeerd bigint;
CREATE INDEX IF NOT EXISTS objecten_te_indexeren ON objecten (aangemaakt) WHERE geindexeerd IS DISTINCT FROM laatste_volgnummer;

CREATE TABLE IF NOT EXISTS zoekindex_kenmerk (
  gemeente   text PRIMARY KEY REFERENCES gemeenten (id),
  kenmerk    text NOT NULL,
  bijgewerkt timestamptz NOT NULL DEFAULT now()
);
