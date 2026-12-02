-- Woo, fase 2 (OA-ontwerp woo): de beoordeling per stuk voor de
-- openbaarmaking. Het stuk zelf verandert niet: de gelakte versie is de
-- geanonimiseerde weergave van de beoordeelde versie (tabel weergaven, soort
-- geanonimiseerd), met haar PDF/A. Hier: beoordeling, gelakte passages met
-- hun weigeringsgrond, keuzes van de behandelaar en wie bevestigde (vier ogen).

CREATE TABLE IF NOT EXISTS woo_stukken (
  procedure       uuid NOT NULL REFERENCES procedures (id),
  object          uuid NOT NULL REFERENCES objecten (identificatie),
  gemeente        text NOT NULL REFERENCES gemeenten (id),
  versie          integer NOT NULL,
  beoordeling     text NOT NULL CHECK (beoordeling IN ('openbaar', 'deels-openbaar', 'niet-openbaar', 'reeds-openbaar')),
  status          text NOT NULL DEFAULT 'concept' CHECK (status IN ('concept', 'bevestigd')),
  passages        jsonb NOT NULL DEFAULT '[]',
  keuzes          jsonb NOT NULL DEFAULT '{}',
  extra           jsonb NOT NULL DEFAULT '[]',
  gronden         text[] NOT NULL DEFAULT '{}',
  toelichting     text,
  beoordeeld      timestamptz NOT NULL DEFAULT now(),
  beoordeeld_door jsonb NOT NULL,
  bevestigd       timestamptz,
  bevestigd_door  jsonb,
  PRIMARY KEY (procedure, object)
);
CREATE INDEX IF NOT EXISTS woo_stukken_object ON woo_stukken (object);

GRANT SELECT, INSERT ON woo_stukken TO oa_app;
GRANT UPDATE (versie, beoordeling, status, passages, keuzes, extra, gronden, toelichting, beoordeeld, beoordeeld_door, bevestigd, bevestigd_door) ON woo_stukken TO oa_app;

ALTER TABLE woo_stukken ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS per_gemeente ON woo_stukken;
CREATE POLICY per_gemeente ON woo_stukken USING (gemeente = current_setting('oa.gemeente', true)) WITH CHECK (gemeente = current_setting('oa.gemeente', true));
