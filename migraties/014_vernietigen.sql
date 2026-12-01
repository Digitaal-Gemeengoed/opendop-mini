-- Vernietigen, overbrengen, legal hold en instellingen per gemeente
-- (OA-ontwerp vernietigen, 1 december 2026).
--
-- Van een vernietigd of overgebracht stuk blijft alleen de identificatie over,
-- met een markering. Inhoud en weergaven gaan uit de opslag, de sleutel wordt
-- vernietigd, de versies en de metadata gaan uit de database, en de details
-- in het logboek worden afgeschermd.

ALTER TABLE objecten ADD COLUMN IF NOT EXISTS vernietigd timestamptz;
ALTER TABLE objecten ADD COLUMN IF NOT EXISTS vernietiging jsonb;
ALTER TABLE objecten ADD COLUMN IF NOT EXISTS legal_hold timestamptz;

-- Eén versie van een persoonlijk stuk: nummer en tijdstip blijven, de rest is weg.
ALTER TABLE versies ADD COLUMN IF NOT EXISTS vernietigd timestamptz;

-- Instellingen per gemeente (beheerportaal), zie Bewaarinstellingen in oa-contract.
ALTER TABLE gemeenten ADD COLUMN IF NOT EXISTS instellingen jsonb NOT NULL DEFAULT '{}'::jsonb;
GRANT UPDATE (instellingen) ON gemeenten TO oa_app;

-- Wat bij vernietigen weg moet. Het logboek houdt ze nooit vast (zie hieronder).
GRANT DELETE ON versies, weergaven, integriteitscontroles, wijzigingsvoorstellen, pii_sleutels TO oa_app;
GRANT UPDATE (vernietigd, sha256, grootte, opslagsleutel, vergelijk_sha256, omgeving) ON versies TO oa_app;

-- Het logboek blijft alleen-toevoegen, met één uitzondering: afschermen. Een
-- afgeschermde gebeurtenis houdt haar plaats (volgnummer, type, tijdstip,
-- object); de vertrouwelijke gegevens gaan eruit en "afgeschermd" komt erin.
-- Bij een persoonlijk stuk mag ook de actor worden afgeschermd. De database
-- toetst dat zelf: elke andere wijziging wordt geweigerd, en afschermen kan
-- niet ongedaan worden gemaakt.
CREATE OR REPLACE FUNCTION gebeurtenissen_alleen_toevoegen() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NOT (OLD.gegevens ? 'afgeschermd')
     AND NEW.id = OLD.id AND NEW.volgnummer = OLD.volgnummer AND NEW.type = OLD.type
     AND NEW.gemeente = OLD.gemeente AND NEW.object_id IS NOT DISTINCT FROM OLD.object_id
     AND NEW.tijdstip = OLD.tijdstip AND OLD.object_id IS NOT NULL
     AND NEW.gegevens = (OLD.gegevens - ARRAY['metadata', 'doorgegeven', 'reden', 'toelichting', 'attributen', 'versleuteld', 'opslag'])
                        || '{"afgeschermd": true}'::jsonb
     AND (NEW.actor = OLD.actor OR NEW.actor = '{"sub": "afgeschermd", "afgeschermd": true}'::jsonb)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'gebeurtenissen worden alleen toegevoegd, nooit gewijzigd of verwijderd (behalve afschermen)';
END;
$$ LANGUAGE plpgsql;

GRANT UPDATE (gegevens, actor) ON gebeurtenissen TO oa_app;

-- Vernietigingslijsten: opgesteld en beoordeeld door informatiebeheer. Na
-- uitvoeren zijn ze (met de regels) de verklaring van vernietiging of
-- overbrenging: per stuk identificatie, objecttype, klasse en datum.
CREATE TABLE IF NOT EXISTS vernietigingslijsten (
  id              uuid PRIMARY KEY,
  gemeente        text NOT NULL REFERENCES gemeenten (id),
  soort           text NOT NULL CHECK (soort IN ('vernietiging', 'overbrenging')),
  status          text NOT NULL DEFAULT 'concept' CHECK (status IN ('concept', 'goedgekeurd', 'afgewezen', 'uitgevoerd')),
  toelichting     text CHECK (length(toelichting) <= 2000),
  opgesteld       timestamptz NOT NULL DEFAULT now(),
  opgesteld_door  jsonb NOT NULL,
  beoordeeld      timestamptz,
  beoordeeld_door jsonb,
  beoordeling     text CHECK (length(beoordeling) <= 2000),
  uitgevoerd      timestamptz,
  archiefdienst   text CHECK (length(archiefdienst) <= 200),
  kenmerk         text CHECK (length(kenmerk) <= 200)
);

CREATE TABLE IF NOT EXISTS vernietigingsregels (
  lijst              uuid NOT NULL REFERENCES vernietigingslijsten (id),
  gemeente           text NOT NULL REFERENCES gemeenten (id),
  object             uuid NOT NULL REFERENCES objecten (identificatie),
  objecttype         text NOT NULL,
  titel              text,
  resultaat          text NOT NULL,
  klasse             text NOT NULL,
  waardering         text NOT NULL,
  archiefactiedatum  date,
  uitkomst           text CHECK (uitkomst IN ('vernietigd', 'overgebracht', 'overgeslagen')),
  reden              text CHECK (length(reden) <= 500),
  op                 timestamptz,
  PRIMARY KEY (lijst, object)
);
CREATE INDEX IF NOT EXISTS vernietigingsregels_object ON vernietigingsregels (object);

GRANT SELECT, INSERT ON vernietigingslijsten, vernietigingsregels TO oa_app;
GRANT UPDATE (status, beoordeeld, beoordeeld_door, beoordeling, uitgevoerd, archiefdienst, kenmerk) ON vernietigingslijsten TO oa_app;
GRANT UPDATE (titel, uitkomst, reden, op) ON vernietigingsregels TO oa_app;

ALTER TABLE vernietigingslijsten ENABLE ROW LEVEL SECURITY;
ALTER TABLE vernietigingsregels ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS per_gemeente ON vernietigingslijsten;
CREATE POLICY per_gemeente ON vernietigingslijsten
  USING (gemeente = current_setting('oa.gemeente', true))
  WITH CHECK (gemeente = current_setting('oa.gemeente', true));
DROP POLICY IF EXISTS per_gemeente ON vernietigingsregels;
CREATE POLICY per_gemeente ON vernietigingsregels
  USING (gemeente = current_setting('oa.gemeente', true))
  WITH CHECK (gemeente = current_setting('oa.gemeente', true));
