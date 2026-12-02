-- Woo, fase 3 (OA-ontwerp woo): een Woo-dossier bevat verwijzingen naar een
-- vaste versie, geen kopieën. Een stuk blijft in zijn eigen map, dossier of
-- zaak; de verwijzing zet de versie vast zolang het verzoek loopt (niet
-- vernietigen, de beoordeelde versie blijft dezelfde). Vraagt de gemeente
-- toestemming van de eigenaar, dan wacht de verwijzing op diens taak.
--
-- De zoekslag legt vast hoe er is gezocht: om later te kunnen verantwoorden
-- dat de zoektocht naar de documenten volledig was.

CREATE TABLE IF NOT EXISTS woo_verwijzingen (
  procedure  uuid NOT NULL REFERENCES procedures (id),
  object     uuid NOT NULL REFERENCES objecten (identificatie),
  gemeente   text NOT NULL REFERENCES gemeenten (id),
  versie     integer NOT NULL,
  status     text NOT NULL CHECK (status IN ('opgenomen', 'wacht-op-eigenaar', 'bezwaar')),
  toegevoegd timestamptz NOT NULL DEFAULT now(),
  door       jsonb NOT NULL,
  eigenaar   jsonb,
  taak       uuid,
  uitkomst   text,
  PRIMARY KEY (procedure, object)
);
CREATE INDEX IF NOT EXISTS woo_verwijzingen_object ON woo_verwijzingen (object);

CREATE TABLE IF NOT EXISTS woo_zoekslagen (
  id         uuid PRIMARY KEY,
  procedure  uuid NOT NULL REFERENCES procedures (id),
  gemeente   text NOT NULL REFERENCES gemeenten (id),
  vraag      text NOT NULL,
  filters    jsonb NOT NULL DEFAULT '{}',
  bronnen    text[] NOT NULL DEFAULT '{}',
  aantal     integer NOT NULL DEFAULT 0,
  toegevoegd integer NOT NULL DEFAULT 0,
  op         timestamptz NOT NULL DEFAULT now(),
  door       jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS woo_zoekslagen_procedure ON woo_zoekslagen (procedure, op);

GRANT SELECT, INSERT, DELETE ON woo_verwijzingen TO oa_app;
GRANT UPDATE (status, uitkomst, taak, eigenaar) ON woo_verwijzingen TO oa_app;
GRANT SELECT, INSERT ON woo_zoekslagen TO oa_app;
-- Een verwijzing intrekken haalt ook de beoordeling van dat stuk weg.
GRANT DELETE ON woo_stukken TO oa_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['woo_verwijzingen', 'woo_zoekslagen'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS per_gemeente ON %I', t);
    EXECUTE format('CREATE POLICY per_gemeente ON %I USING (gemeente = current_setting(''oa.gemeente'', true)) WITH CHECK (gemeente = current_setting(''oa.gemeente'', true))', t);
  END LOOP;
END $$;
