-- Procedures, taken en werkgroepen (OA-ontwerp woo, fase 1).
--
-- Een procedure is de behandeling van een dossier met een eigen proces; de
-- eerste soort is het Woo-verzoek, met de termijnen van artikel 4.4 Woo. Het
-- dossier zelf is een gewoon object (aggregatie 'dossier'); de procedure
-- staat ernaast, zodat het register van het dossier niet verandert als de
-- behandeling een stap verder gaat.
--
-- Een taak hoort bij een procedure, een object (dossier of bestand), of
-- beide, en staat op naam van een medewerker of een werkgroep. Werkgroepen
-- beheert de gemeente in het beheerportaal. Medewerkers kent het platform
-- alleen van gezien: wie de assistent gebruikte (sub en naam), om een taak
-- aan toe te wijzen.

CREATE TABLE IF NOT EXISTS procedures (
  id               uuid PRIMARY KEY,
  gemeente         text NOT NULL REFERENCES gemeenten (id),
  soort            text NOT NULL CHECK (soort IN ('woo-verzoek')),
  dossier          uuid NOT NULL REFERENCES objecten (identificatie),
  kenmerk          text CHECK (length(kenmerk) <= 100),
  onderwerp        text CHECK (length(onderwerp) <= 500),
  ontvangen        date NOT NULL,
  stap             text NOT NULL,
  verdaagd         boolean NOT NULL DEFAULT false,
  verdaagd_reden   text CHECK (length(verdaagd_reden) <= 1000),
  opschortingen    jsonb NOT NULL DEFAULT '[]',
  besloten         date,
  afgerond         timestamptz,
  coordinator      jsonb,
  behandelaar      jsonb,
  aangemaakt       timestamptz NOT NULL DEFAULT now(),
  aangemaakt_door  jsonb NOT NULL,
  bijgewerkt       timestamptz NOT NULL DEFAULT now()
);
-- Eén lopende procedure per dossier.
CREATE UNIQUE INDEX IF NOT EXISTS procedures_dossier ON procedures (dossier) WHERE afgerond IS NULL;

CREATE TABLE IF NOT EXISTS procedurelog (
  id         bigserial PRIMARY KEY,
  procedure  uuid NOT NULL REFERENCES procedures (id),
  gemeente   text NOT NULL REFERENCES gemeenten (id),
  op         timestamptz NOT NULL DEFAULT now(),
  door       jsonb NOT NULL,
  soort      text NOT NULL,
  tekst      text NOT NULL CHECK (length(tekst) <= 2000)
);
CREATE INDEX IF NOT EXISTS procedurelog_procedure ON procedurelog (procedure, op);

CREATE TABLE IF NOT EXISTS werkgroepen (
  id            uuid PRIMARY KEY,
  gemeente      text NOT NULL REFERENCES gemeenten (id),
  naam          text NOT NULL CHECK (length(naam) BETWEEN 1 AND 100),
  omschrijving  text CHECK (length(omschrijving) <= 500),
  leden         jsonb NOT NULL DEFAULT '[]',
  vervallen     timestamptz
);

CREATE TABLE IF NOT EXISTS taken (
  id                 uuid PRIMARY KEY,
  gemeente           text NOT NULL REFERENCES gemeenten (id),
  procedure          uuid REFERENCES procedures (id),
  object             uuid REFERENCES objecten (identificatie),
  soort              text NOT NULL CHECK (soort IN ('vergaren', 'metadateren', 'anonimiseren', 'bevestigen', 'toestemming', 'zienswijze', 'overig')),
  titel              text NOT NULL CHECK (length(titel) BETWEEN 1 AND 200),
  toelichting        text CHECK (length(toelichting) <= 2000),
  aan_soort          text NOT NULL CHECK (aan_soort IN ('medewerker', 'werkgroep')),
  aan                text NOT NULL,
  aan_naam           text,
  deadline           date,
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'bezig', 'afgerond', 'geweigerd', 'vervallen')),
  aangemaakt         timestamptz NOT NULL DEFAULT now(),
  aangemaakt_door    jsonb NOT NULL,
  afgehandeld        timestamptz,
  afgehandeld_door   jsonb,
  uitkomst           text CHECK (length(uitkomst) <= 2000),
  CHECK (procedure IS NOT NULL OR object IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS taken_aan ON taken (aan) WHERE status IN ('open', 'bezig');
CREATE INDEX IF NOT EXISTS taken_procedure ON taken (procedure);
CREATE INDEX IF NOT EXISTS taken_object ON taken (object);

CREATE TABLE IF NOT EXISTS medewerkers_gezien (
  gemeente  text NOT NULL REFERENCES gemeenten (id),
  sub       text NOT NULL,
  naam      text,
  laatst    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (gemeente, sub)
);

GRANT SELECT, INSERT ON procedures, procedurelog, werkgroepen, taken, medewerkers_gezien TO oa_app;
GRANT USAGE ON SEQUENCE procedurelog_id_seq TO oa_app;
GRANT UPDATE (kenmerk, onderwerp, ontvangen, stap, verdaagd, verdaagd_reden, opschortingen, besloten, afgerond, coordinator, behandelaar, bijgewerkt) ON procedures TO oa_app;
GRANT UPDATE (naam, omschrijving, leden, vervallen) ON werkgroepen TO oa_app;
GRANT UPDATE (status, afgehandeld, afgehandeld_door, uitkomst, deadline, aan_soort, aan, aan_naam) ON taken TO oa_app;
GRANT UPDATE (naam, laatst) ON medewerkers_gezien TO oa_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['procedures', 'procedurelog', 'werkgroepen', 'taken', 'medewerkers_gezien'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS per_gemeente ON %I', t);
    EXECUTE format('CREATE POLICY per_gemeente ON %I USING (gemeente = current_setting(''oa.gemeente'', true)) WITH CHECK (gemeente = current_setting(''oa.gemeente'', true))', t);
  END LOOP;
END
$$;
