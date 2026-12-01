/**
 * Aggregaties: map, dossier en zaak (OA-ontwerp aggregaties, 1 december 2026).
 *
 * Een aggregatie is een object zonder eigen inhoud, met metadata, een
 * classificatie en eventueel een legal hold. Een object hoort bij hoogstens
 * één aggregatie, via een expliciete relatie (onderdeel_van) met een
 * gebeurtenis; aggregaties kunnen in elkaar zitten.
 *
 * Wat een stuk van zijn aggregaties erft, rekent het platform bij het lezen
 * uit (een verwijzing, geen kopie): sluit een zaak of verandert haar
 * classificatie, dan volgen de stukken erin.
 * - Bepalend: de classificatie en de bewaartermijn (van de dichtstbijzijnde
 *   aggregatie met een classificatie), tenzij het stuk met een reden afwijkt;
 *   een legal hold; de minimale vertrouwelijkheid.
 * - Voorstel: informatiecategorie, taak, zaak en dossier, als het stuk ze
 *   zelf nog niet heeft.
 *
 * De bewaartermijn van een aggregatie gaat in als ze wordt afgesloten
 * (status "afgesloten"); voor de stukken erin geldt diezelfde brondatum.
 */
import {
  bepaalBewaren,
  rollenVan,
  rolWaarden,
  vertrouwelijkGenoeg,
  type Actor,
  type AggregatieOnderdeel,
  type AggregatieVerwijzing,
  type Aggregatieniveau,
  type Classificatie,
  type Geerfd,
  type Objecttype,
  type Rol,
} from "@digitaalgemeengoed/oa-contract";
import type { Client } from "./db.js";
import { leesClassificatiemodel, lijstVan, toetsVergrendeling } from "./classificatie.js";
import { PlatformFout, leesObject, leesObjecttype, legGebeurtenisVast, vergrendel, zetInOutbox, type ObjectMetStaat } from "./objecten.js";

/** Zo diep zoeken we naar boven en naar beneden; dieper is vrijwel zeker een fout. */
const MAX_DIEPTE = 12;

interface Schakel {
  identificatie: string;
  aggregatie: Aggregatieniveau;
  metadata: Record<string, unknown>;
  objecttype_naam: string;
  objecttype_versie: number;
  classificatie: Classificatie | null;
  statusdata: Record<string, string> | null;
  legal_hold: Date | null;
  afwijking: unknown;
  vernietigd: Date | null;
  diepte: number;
}

/** De aggregaties boven een object, de dichtstbijzijnde eerst. */
export async function keten(c: Client, onderdeelVan: string | null): Promise<Schakel[]> {
  if (!onderdeelVan) return [];
  const r = await c.query(
    `WITH RECURSIVE k AS (
       SELECT o.*, 1 AS diepte FROM objecten o WHERE o.identificatie = $1
       UNION ALL
       SELECT o.*, k.diepte + 1 FROM objecten o JOIN k ON o.identificatie = k.onderdeel_van WHERE k.diepte < $2
     )
     SELECT identificatie, aggregatie, metadata, objecttype_naam, objecttype_versie, classificatie, statusdata, legal_hold, afwijking, vernietigd, diepte
       FROM k ORDER BY diepte`,
    [onderdeelVan, MAX_DIEPTE],
  );
  return r.rows as Schakel[];
}

function typeVan(c: Client, naam: string, versie: number): Promise<Objecttype> {
  return leesObjecttype(c, naam, versie);
}

async function verwijzing(c: Client, s: Pick<Schakel, "identificatie" | "aggregatie" | "metadata" | "objecttype_naam" | "objecttype_versie">): Promise<AggregatieVerwijzing> {
  const t = await typeVan(c, s.objecttype_naam, s.objecttype_versie).catch(() => null);
  const titel = t ? (rolWaarden(t.schema, s.metadata).titel ?? null) : null;
  return { identificatie: s.identificatie, niveau: s.aggregatie, titel };
}

/** De bewaartermijn van een aggregatie gaat in bij afsluiten: de brondatum voor de selectielijst. */
export function statusdataVoorBewaren(aggregatie: boolean, statusdata: Record<string, string> | null, termijnStartBij: string): Record<string, string> {
  const s = statusdata ?? {};
  if (!aggregatie) return s;
  return s.afgesloten ? { ...s, [termijnStartBij]: s.afgesloten } : Object.fromEntries(Object.entries(s).filter(([k]) => k !== termijnStartBij));
}

const MET_LIDWOORD: Record<Aggregatieniveau, string> = { map: "de map", dossier: "het dossier", zaak: "de zaak" };

/** De uitleg bij het bewaren in woorden van de aggregatie: de termijn gaat in bij afsluiten, niet bij een status van het stuk. */
function uitlegVoorAggregatie<T extends { uitleg: string } | null | undefined>(b: T, termijnStartBij: string, niveau: Aggregatieniveau): T {
  if (!b) return b;
  const wie = MET_LIDWOORD[niveau];
  const uitleg = b.uitleg
    .replace(`het stuk is nog niet ${termijnStartBij}`, `${wie} is nog niet afgesloten`)
    .replace(`na ${termijnStartBij}`, `na het afsluiten van ${wie}`);
  return { ...b, uitleg };
}

/** Rollen die een stuk als voorstel van zijn aggregatie krijgt. */
const VOORSTEL_ROLLEN: Rol[] = ["informatiecategorie", "taak", "zaak", "dossier", "vertrouwelijkheid"];

/**
 * Wat leesObject toevoegt: de aggregaties boven het object en wat het
 * daarvan erft. Een aggregatie of stuk zonder aggregatie blijft zoals het is.
 */
export async function metErfenis(
  c: Client,
  o: ObjectMetStaat,
  rij: { aggregatie: Aggregatieniveau | null; onderdeel_van: string | null; afwijking: { reden: string; door: string; op: string } | null },
  type: Objecttype,
): Promise<ObjectMetStaat> {
  const uit: ObjectMetStaat = { ...o, aggregatie: rij.aggregatie, afwijking: rij.afwijking ?? null };
  if (rij.aggregatie) {
    const n = await c.query("SELECT count(*)::int AS n FROM objecten WHERE onderdeel_van = $1", [o.identificatie]);
    uit.aantalOnderdelen = n.rows[0].n;
    if (uit.bewaren && uit.classificatie) {
      const model = await leesClassificatiemodel(c, uit.classificatie.modelversie);
      if (model) uit.bewaren = uitlegVoorAggregatie(uit.bewaren, model.config.termijnStartBij, rij.aggregatie);
    }
  }
  const k = await keten(c, rij.onderdeel_van);
  if (!k.length) return uit;
  const refs = await Promise.all(k.map((s) => verwijzing(c, s)));
  uit.onderdeelVan = refs;
  if (o.vernietigd) return uit;
  const geerfd: Geerfd = { van: refs[0]! };

  // Legal hold: van welke aggregatie dan ook boven het stuk.
  if (!uit.legalHold) {
    const i = k.findIndex((s) => s.legal_hold);
    if (i >= 0) uit.legalHold = { sinds: k[i]!.legal_hold!.toISOString(), van: refs[i]! };
  }

  // Classificatie en bewaren: van de dichtstbijzijnde aggregatie met een classificatie, tenzij het stuk afwijkt.
  if (!rij.afwijking && o.aard !== "persoonlijk") {
    const i = k.findIndex((s) => s.classificatie);
    if (i >= 0) {
      const s = k[i]!;
      const model = await leesClassificatiemodel(c, s.classificatie!.modelversie);
      uit.classificatie = s.classificatie;
      uit.bewaren = model
        ? uitlegVoorAggregatie(bepaalBewaren(model.config, lijstVan(model.config), s.classificatie!, statusdataVoorBewaren(true, s.statusdata, model.config.termijnStartBij)), model.config.termijnStartBij, s.aggregatie)
        : null;
      geerfd.classificatie = refs[i]!;
    }
  }

  if (o.aard !== "persoonlijk") {
    // Vertrouwelijkheid: ten minste de strengste van de aggregaties erboven, in de volgorde van de waardelijst van het stuk.
    const sleutel = rollenVan(type.schema).vertrouwelijkheid;
    const opties = sleutel ? optiesVan(type, sleutel) : undefined;
    if (sleutel && opties) {
      let minimum: { waarde: string; van: AggregatieVerwijzing } | null = null;
      for (const [i, s] of k.entries()) {
        const t = await typeVan(c, s.objecttype_naam, s.objecttype_versie).catch(() => null);
        const w = t ? rolWaarden(t.schema, s.metadata).vertrouwelijkheid : undefined;
        if (!w || !opties.includes(w)) continue;
        if (!minimum || opties.indexOf(w) > opties.indexOf(minimum.waarde)) minimum = { waarde: w, van: refs[i]! };
      }
      if (minimum) geerfd.vertrouwelijkheid = { minimum: minimum.waarde, van: minimum.van };
    }
    // Voorstellen: de dichtstbijzijnde aggregatie die de rol heeft; alleen wat het stuk nog niet heeft.
    const eigenRollen = rollenVan(type.schema);
    const voorstel: Record<string, string> = {};
    for (const rol of VOORSTEL_ROLLEN) {
      const veld = eigenRollen[rol];
      if (!veld || (o.metadata[veld] !== undefined && o.metadata[veld] !== "")) continue;
      for (const s of k) {
        const t = await typeVan(c, s.objecttype_naam, s.objecttype_versie).catch(() => null);
        if (!t) continue;
        const w = rolWaarden(t.schema, s.metadata);
        // Een dossier zonder kenmerk: dan de naam als dossier.
        const waarde = rol === "dossier" && s.aggregatie === "dossier" ? (w.dossier ?? w.titel) : w[rol];
        if (!waarde) continue;
        const opties = optiesVan(type, veld);
        if (opties && !opties.includes(waarde)) continue;
        voorstel[veld] = waarde;
        break;
      }
    }
    if (Object.keys(voorstel).length) geerfd.voorstel = voorstel;
  }
  uit.geerfd = geerfd;
  return uit;
}

function optiesVan(type: Objecttype, veld: string): string[] | undefined {
  const e = (type.schema as { properties?: Record<string, { enum?: unknown[] }> }).properties?.[veld]?.enum;
  return Array.isArray(e) ? e.map(String) : undefined;
}

// ---------------------------------------------------------------------------
// Een object in of uit een aggregatie
// ---------------------------------------------------------------------------

async function rijVan(c: Client, id: string) {
  const r = await c.query(
    "SELECT identificatie, aard, aggregatie, onderdeel_van, metadata, objecttype_naam, objecttype_versie, vernietigd, afwijking FROM objecten WHERE identificatie = $1",
    [id],
  );
  if (!r.rowCount) throw new PlatformFout(404, "object-onbekend", "Dit object bestaat niet.");
  return r.rows[0];
}

/**
 * Een object in een aggregatie zetten, of eruit halen (aggregatie null).
 * Een persoonlijk stuk kan niet in een aggregatie: die is zakelijk. Is het
 * stuk minder vertrouwelijk dan de aggregatie, dan wordt het verhoogd (met
 * een gebeurtenis); minder vertrouwelijk dan de aggregatie mag het niet zijn.
 */
export async function zetOnderdeelVan(
  c: Client,
  gemeente: string,
  actor: Actor,
  id: string,
  aggregatie: string | null,
  verwachteVolgnummer?: number,
): Promise<ObjectMetStaat> {
  await vergrendel(c, id, verwachteVolgnummer);
  const rij = await rijVan(c, id);
  await toetsVergrendeling(c, id, actor, "metadata");
  if (aggregatie === null) {
    if (!rij.onderdeel_van) return leesObject(c, id);
    const g = await legGebeurtenisVast(c, gemeente, "relatie.losgemaakt", id, actor, { aggregatie: rij.onderdeel_van });
    await c.query("UPDATE objecten SET onderdeel_van = NULL, afwijking = NULL, laatste_volgnummer = $2 WHERE identificatie = $1", [id, g.volgnummer]);
    await zetInOutbox(c, gemeente, g.volgnummer, "opslagbescherming");
    return leesObject(c, id);
  }
  if (!/^[0-9a-f-]{36}$/i.test(aggregatie)) throw new PlatformFout(404, "aggregatie-onbekend", "Deze map, dit dossier of deze zaak bestaat niet.");
  if (rij.aard === "persoonlijk") throw new PlatformFout(409, "persoonlijk-geen-aggregatie", "Een persoonlijk stuk hoort niet bij een map, dossier of zaak: die zijn zakelijk. Maak het eerst zakelijk.");
  const doel = await c.query("SELECT aggregatie, vernietigd FROM objecten WHERE identificatie = $1", [aggregatie]);
  if (!doel.rowCount) throw new PlatformFout(404, "aggregatie-onbekend", "Deze map, dit dossier of deze zaak bestaat niet.");
  if (!doel.rows[0].aggregatie) throw new PlatformFout(409, "geen-aggregatie", "Dat object is geen map, dossier of zaak.");
  if (doel.rows[0].vernietigd) throw new PlatformFout(409, "aggregatie-vernietigd", "Deze aggregatie is vernietigd of overgebracht.");
  if (rij.onderdeel_van === aggregatie) return leesObject(c, id);
  // Geen kringen: de aggregatie mag niet in dit object zitten.
  if (aggregatie === id || (await keten(c, aggregatie)).some((s) => s.identificatie === id)) {
    throw new PlatformFout(409, "aggregatie-kring", "Dan zou de aggregatie in zichzelf zitten.");
  }
  const g = await legGebeurtenisVast(c, gemeente, "relatie.onderdeel-van", id, actor, { aggregatie, ...(rij.onderdeel_van ? { was: rij.onderdeel_van } : {}) });
  await c.query("UPDATE objecten SET onderdeel_van = $2, laatste_volgnummer = $3 WHERE identificatie = $1", [id, aggregatie, g.volgnummer]);
  await zetInOutbox(c, gemeente, g.volgnummer, "opslagbescherming");
  await verhoogVertrouwelijkheid(c, gemeente, actor, id);
  return leesObject(c, id);
}

/**
 * Is een object (of iets eronder) minder vertrouwelijk dan wat het van zijn
 * aggregaties erft, dan wordt het verhoogd. Geeft het aantal verhoogde objecten.
 */
export async function verhoogVertrouwelijkheid(c: Client, gemeente: string, actor: Actor, id: string): Promise<number> {
  let n = 0;
  const lijst = [id, ...(await nakomelingen(c, id))];
  for (const x of lijst) {
    const o = await leesObject(c, x);
    const min = o.geerfd?.vertrouwelijkheid;
    if (!min || o.aard === "persoonlijk" || o.vernietigd) continue;
    const type = await leesObjecttype(c, o.objecttype.naam, o.objecttype.versie);
    const sleutel = rollenVan(type.schema).vertrouwelijkheid;
    if (!sleutel) continue;
    const huidig = String(o.metadata[sleutel] ?? "");
    if (huidig && vertrouwelijkGenoeg(optiesVan(type, sleutel), huidig, min.minimum)) continue;
    const metadata = { ...o.metadata, [sleutel]: min.minimum };
    const g = await legGebeurtenisVast(c, gemeente, "metadata.vastgelegd", x, actor, {
      metadata,
      gewijzigd: [sleutel],
      doorgegeven: { van: min.van.identificatie, vertrouwelijkheid: min.minimum },
    });
    await c.query("UPDATE objecten SET metadata = $2, laatste_volgnummer = $3 WHERE identificatie = $1", [x, metadata, g.volgnummer]);
    await zetInOutbox(c, gemeente, g.volgnummer, "zoekindex");
    n++;
  }
  return n;
}

/** Toets bij nieuwe metadata: niet minder vertrouwelijk dan de aggregaties erboven. */
export async function toetsVertrouwelijkheid(c: Client, o: ObjectMetStaat, type: Objecttype, metadata: Record<string, unknown>): Promise<void> {
  const min = o.geerfd?.vertrouwelijkheid;
  const sleutel = rollenVan(type.schema).vertrouwelijkheid;
  if (!min || !sleutel) return;
  const w = String(metadata[sleutel] ?? "");
  if (!w || vertrouwelijkGenoeg(optiesVan(type, sleutel), w, min.minimum)) return;
  const naam = min.van.titel ? `${min.van.niveau} ${min.van.titel}` : `de ${min.van.niveau}`;
  throw new PlatformFout(422, "metadata-ongeldig", `Dit stuk zit in ${naam} en is daarom ten minste ${min.minimum}.`, [
    { veld: sleutel, melding: `Ten minste ${min.minimum}, zoals ${naam}.` },
  ]);
}

/** Alle objecten onder een aggregatie (in welke diepte dan ook). */
export async function nakomelingen(c: Client, id: string): Promise<string[]> {
  const r = await c.query(
    `WITH RECURSIVE n AS (
       SELECT identificatie, 1 AS diepte FROM objecten WHERE onderdeel_van = $1
       UNION ALL
       SELECT o.identificatie, n.diepte + 1 FROM objecten o JOIN n ON o.onderdeel_van = n.identificatie WHERE n.diepte < $2
     ) SELECT identificatie, max(diepte) AS diepte FROM n GROUP BY identificatie ORDER BY max(diepte) DESC`,
    [id, MAX_DIEPTE],
  );
  return r.rows.map((x) => x.identificatie as string);
}

/** De objecten die direct in een aggregatie zitten, met titel en een paar kenmerken. */
export async function onderdelen(c: Client, id: string, actor: Actor): Promise<AggregatieOnderdeel[]> {
  const a = await rijVan(c, id);
  if (!a.aggregatie) throw new PlatformFout(409, "geen-aggregatie", "Dit object is geen map, dossier of zaak.");
  const r = await c.query(
    `SELECT o.identificatie, o.objecttype_naam, o.objecttype_versie, o.metadata, o.aggregatie, o.afwijking, o.vernietigd, o.aard, o.aangemaakt_door,
            (SELECT formaat FROM versies v WHERE v.object = o.identificatie ORDER BY nummer DESC LIMIT 1) AS formaat
       FROM objecten o WHERE o.onderdeel_van = $1 ORDER BY o.aggregatie NULLS LAST, o.aangemaakt LIMIT 2000`,
    [id],
  );
  const uit: AggregatieOnderdeel[] = [];
  for (const x of r.rows) {
    if (x.aard === "persoonlijk" && x.aangemaakt_door !== actor.sub) continue;
    const t = await typeVan(c, x.objecttype_naam, x.objecttype_versie).catch(() => null);
    const titel = t ? (rolWaarden(t.schema, x.metadata).titel ?? null) : null;
    uit.push({
      identificatie: x.identificatie,
      objecttype: x.objecttype_naam,
      titel,
      ...(x.aggregatie ? { aggregatie: x.aggregatie } : {}),
      ...(x.afwijking ? { afwijking: true } : {}),
      ...(x.vernietigd ? { vernietigd: x.vernietigd.toISOString() } : {}),
      ...(x.formaat ? { formaat: x.formaat } : {}),
    });
  }
  return uit;
}

// ---------------------------------------------------------------------------
// Afwijken van de classificatie van de aggregatie
// ---------------------------------------------------------------------------

/**
 * Voor het classificeren van een stuk in een aggregatie die zelf een
 * classificatie heeft: zonder reden niet (het stuk volgt de aggregatie); met
 * reden wordt het een afwijking, met een gebeurtenis.
 */
export async function toetsAfwijking(c: Client, gemeente: string, actor: Actor, id: string, reden: string | undefined): Promise<void> {
  const rij = await rijVan(c, id);
  if (rij.afwijking) return;
  const k = await keten(c, rij.onderdeel_van);
  const i = k.findIndex((s) => s.classificatie);
  if (i < 0) return;
  const ref = await verwijzing(c, k[i]!);
  const naam = ref.titel ? `${ref.niveau} ${ref.titel}` : `de ${ref.niveau}`;
  if (!reden?.trim()) {
    throw new PlatformFout(409, "classificatie-geerfd", `Dit stuk volgt de classificatie van ${naam}. Wil je afwijken, geef dan een reden.`, { van: ref });
  }
  const afwijking = { reden: reden.trim().slice(0, 1000), door: actor.naam ?? actor.sub, op: new Date().toISOString() };
  const g = await legGebeurtenisVast(c, gemeente, "classificatie.afgeweken", id, actor, { van: ref.identificatie, reden: afwijking.reden });
  await c.query("UPDATE objecten SET afwijking = $2, laatste_volgnummer = $3 WHERE identificatie = $1", [id, { ...afwijking, op: g.tijdstip }, g.volgnummer]);
}

/** Weer de classificatie van de aggregatie volgen. De eigen classificatie blijft in het logboek. */
export async function volgClassificatie(c: Client, gemeente: string, actor: Actor, id: string, verwachteVolgnummer?: number): Promise<ObjectMetStaat> {
  await vergrendel(c, id, verwachteVolgnummer);
  await toetsVergrendeling(c, id, actor, "metadata");
  const rij = await rijVan(c, id);
  if (!rij.afwijking) return leesObject(c, id);
  const g = await legGebeurtenisVast(c, gemeente, "classificatie.gevolgd", id, actor, { van: rij.onderdeel_van });
  await c.query("UPDATE objecten SET afwijking = NULL, laatste_volgnummer = $2 WHERE identificatie = $1", [id, g.volgnummer]);
  await zetInOutbox(c, gemeente, g.volgnummer, "opslagbescherming");
  return leesObject(c, id);
}

