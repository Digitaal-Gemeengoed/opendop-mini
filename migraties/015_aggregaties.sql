-- Aggregaties: map, dossier en zaak (OA-ontwerp aggregaties, 1 december 2026).
--
-- Een aggregatie is een object zonder eigen inhoud, met metadata, een
-- classificatie en een legal hold. Een object hoort bij hoogstens één
-- aggregatie (onderdeel_van); dat is een expliciete relatie met een
-- gebeurtenis, niet een gevolg van de plek waar een bestand staat.
--
-- Erven gaat via de verwijzing, niet via een kopie: sluit een zaak, dan
-- volgen de stukken erin. Een stuk dat met een reden afwijkt, houdt zijn
-- eigen classificatie (afwijking).

ALTER TABLE objecten ADD COLUMN IF NOT EXISTS aggregatie text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'objecten_aggregatie') THEN
    ALTER TABLE objecten ADD CONSTRAINT objecten_aggregatie CHECK (aggregatie IS NULL OR aggregatie IN ('map', 'dossier', 'zaak'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'objecten_onderdeel_van') THEN
    ALTER TABLE objecten ADD COLUMN IF NOT EXISTS onderdeel_van uuid;
    ALTER TABLE objecten ADD CONSTRAINT objecten_onderdeel_van FOREIGN KEY (onderdeel_van) REFERENCES objecten (identificatie);
    ALTER TABLE objecten ADD CONSTRAINT objecten_niet_in_zichzelf CHECK (onderdeel_van IS DISTINCT FROM identificatie);
  END IF;
END
$$;
ALTER TABLE objecten ADD COLUMN IF NOT EXISTS afwijking jsonb;
CREATE INDEX IF NOT EXISTS objecten_onderdeel_van ON objecten (onderdeel_van) WHERE onderdeel_van IS NOT NULL;
