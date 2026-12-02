/**
 * Vernietigen, overbrengen en legal hold (OA-ontwerp vernietigen).
 *
 * Twee regimes:
 * - Een persoonlijk stuk valt buiten het archief: de maker mag het vernietigen
 *   (alle versies, of één versie), tenzij er een legal hold op staat.
 * - Een zakelijk stuk vernietigt niemand zelf: dat gaat via een
 *   vernietigingslijst van informatiebeheer, na de bewaartermijn en bij
 *   waardering "vernietigen", of na overbrenging naar een archiefdienst
 *   (waardering "blijvend bewaren"). De lijst is daarna de verklaring van
 *   vernietiging of overbrenging.
 *
 * Vernietigen betekent: de inhoud en weergaven uit de opslag (de worker
 * ruimt op; weigert de opslag, dan is de inhoud toch onleesbaar), de sleutel
 * van het object en die van de persoonsgegevens vernietigd (crypto-shredding:
 * ook back-ups worden onleesbaar), de versies, metadata, classificatie en
 * persoonsgegevens uit de database, en de vertrouwelijke gegevens in het
 * logboek afgeschermd. Van het stuk blijft de identificatie over, met de
 * markering vernietigd of overgebracht. Bij een zakelijk stuk blijft in het
 * logboek wie wat deed (verantwoording); bij een persoonlijk stuk ook dat niet.
 */
import { randomUUID } from "node:crypto";
import { nakomelingen } from "./aggregaties.js";
import { inLopendWooVerzoek } from "./openbaarmaking.js";
import {
  STANDAARD_BEWAARINSTELLINGEN,
  rolWaarden,
  type Actor,
  type Bewaarinstellingen,
  type Vernietigingslijst,
  type Vernietigingsregel,
} from "@digitaalgemeengoed/oa-contract";
import type { Client } from "./db.js";
import {
  legGebeurtenisVast,
  leesObject,
  leesObjecttype,
  PlatformFout,
  VERNIETIGD,
  VERTROUWELIJK,
  zetInOutbox,
  type Middelen,
  type ObjectMetStaat,
} from "./objecten.js";

// ---------------------------------------------------------------------------
// Instellingen per gemeente
// ---------------------------------------------------------------------------

export async function leesInstellingen(c: Client, gemeente: string): Promise<Bewaarinstellingen> {
  const r = await c.query("SELECT instellingen FROM gemeenten WHERE id = $1", [gemeente]);
  const eigen = (r.rows[0]?.instellingen ?? {}) as Partial<Bewaarinstellingen>;
  const uit = { ...STANDAARD_BEWAARINSTELLINGEN };
  for (const k of Object.keys(uit) as (keyof Bewaarinstellingen)[]) if (typeof eigen[k] === "boolean") uit[k] = eigen[k]!;
  return uit;
}

export async function zetInstellingen(c: Client, gemeente: string, actor: Actor, nieuw: Partial<Bewaarinstellingen>): Promise<Bewaarinstellingen> {
  eisBeheerder(actor);
  const oud = await leesInstellingen(c, gemeente);
  const samen = { ...oud };
  for (const k of Object.keys(STANDAARD_BEWAARINSTELLINGEN) as (keyof Bewaarinstellingen)[]) if (typeof nieuw[k] === "boolean") samen[k] = nieuw[k]!;
  const gewijzigd = (Object.keys(samen) as (keyof Bewaarinstellingen)[]).filter((k) => samen[k] !== oud[k]);
  if (!gewijzigd.length) return samen;
  await c.query("UPDATE gemeenten SET instellingen = instellingen || $2::jsonb WHERE id = $1", [gemeente, JSON.stringify(samen)]);
  await legGebeurtenisVast(c, gemeente, "gemeente.instellingen-gewijzigd", null, actor, Object.fromEntries(gewijzigd.map((k) => [k, samen[k]])));
  return samen;
}

function eisBeheerder(actor: Actor): void {
  if (!actor.beheerder) throw new PlatformFout(403, "geen-beheerder", "Dit is voorbehouden aan informatiebeheer (rol beheerder).");
}

// ---------------------------------------------------------------------------
// Hulpjes
// ---------------------------------------------------------------------------

interface Rij {
  identificatie: string;
  aard: "zakelijk" | "persoonlijk";
  aangemaakt_door: string;
  versleuteld: boolean;
  sleutel_verpakt: string | null;
  legal_hold: Date | null;
  vernietigd: Date | null;
}

async function vergrendelRij(c: Client, id: string): Promise<Rij> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new PlatformFout(404, "object-onbekend", "Dit object bestaat niet.");
  const r = await c.query<Rij>(
    "SELECT identificatie, aard, aangemaakt_door, versleuteld, sleutel_verpakt, legal_hold, vernietigd FROM objecten WHERE identificatie = $1 FOR UPDATE",
    [id],
  );
  if (!r.rowCount) throw new PlatformFout(404, "object-onbekend", "Dit object bestaat niet.");
  if (r.rows[0]!.vernietigd) throw VERNIETIGD();
  return r.rows[0]!;
}

const LEGAL_HOLD = () =>
  new PlatformFout(409, "legal-hold", "Op dit stuk staat een legal hold: het mag niet worden vernietigd of onleesbaar gemaakt, ook niet na de bewaartermijn.");

/** Wat er van een object (of één versie) in de opslag staat. */
async function opslagsleutels(c: Client, id: string, nummer?: number): Promise<{ sleutel: string; ruimte: string }[]> {
  const extra = nummer === undefined ? "" : " AND nummer = $2";
  const p = nummer === undefined ? [id] : [id, nummer];
  const v = await c.query(`SELECT opslagsleutel AS sleutel, ruimte FROM versies WHERE object = $1 AND opslagsleutel <> ''${extra}`, p);
  const w = await c.query(`SELECT opslagsleutel AS sleutel, ruimte FROM weergaven WHERE object = $1${extra}`, p);
  return [...v.rows, ...w.rows].map((x) => ({ sleutel: x.sleutel, ruimte: x.ruimte ?? "zakelijk" }));
}

/**
 * De vertrouwelijke gegevens in het logboek van een object afschermen. De
 * databasetrigger (migratie 014) laat alleen deze wijziging toe; ze kan niet
 * ongedaan worden gemaakt. Met ookActor (persoonlijk stuk): ook wie het deed.
 */
export async function schermLogboekAf(c: Client, id: string, ookActor: boolean): Promise<number> {
  const r = await c.query(
    `UPDATE gebeurtenissen
        SET gegevens = (gegevens - $2::text[]) || '{"afgeschermd": true}'::jsonb,
            actor = CASE WHEN $3 THEN '{"sub": "afgeschermd", "afgeschermd": true}'::jsonb ELSE actor END
      WHERE object_id = $1 AND NOT gegevens ? 'afgeschermd'`,
    [id, [...VERTROUWELIJK, "versleuteld", "opslag"], ookActor],
  );
  return r.rowCount ?? 0;
}

/**
 * Mag dit stuk onleesbaar worden gemaakt of vernietigd? Niet onder legal hold;
 * een zakelijk stuk niet zolang de bewaartermijn loopt of bij blijvend bewaren.
 * Geldt ook voor sleutelvernietiging: die omzeilt anders de Object Lock van
 * de opslag (de opslag weigert verwijderen, maar zonder sleutel is de inhoud weg).
 */
export async function toetsBescherming(c: Client, id: string, wat: "onleesbaar" | "pii" | "vernietigen"): Promise<void> {
  const r = await c.query("SELECT aard, legal_hold FROM objecten WHERE identificatie = $1", [id]);
  if (!r.rowCount) throw new PlatformFout(404, "object-onbekend", "Dit object bestaat niet.");
  if (r.rows[0].legal_hold) throw LEGAL_HOLD();
  // Een lopend Woo-verzoek zet de stukken vast (OA-ontwerp woo, fase 3).
  if (wat !== "pii") {
    const woo = await inLopendWooVerzoek(c, id);
    if (woo) throw new PlatformFout(409, "woo-verzoek", `Dit stuk valt onder het lopende Woo-verzoek ${woo}: het blijft bewaard tot het verzoek is afgerond.`);
  }
  // Ook een legal hold op de map, het dossier of de zaak waar het stuk in zit.
  const o = await leesObject(c, id);
  if (o.legalHold) throw LEGAL_HOLD();
  if (wat === "pii" || r.rows[0].aard === "persoonlijk") return;
  const b = o.bewaren;
  if (!b) return; // nog niet geclassificeerd: geen bekende bewaartermijn
  if (b.waardering === "blijvend-bewaren") {
    throw new PlatformFout(409, "blijvend-bewaren", "Dit stuk wordt blijvend bewaard: het gaat naar het archief en wordt niet vernietigd of onleesbaar gemaakt.");
  }
  if (!b.archiefactiedatum || b.archiefactiedatum > vandaag()) {
    throw new PlatformFout(409, "bewaartermijn-loopt", b.archiefactiedatum
      ? `De bewaartermijn loopt nog tot ${b.archiefactiedatum}; tot dan mag het stuk niet worden vernietigd of onleesbaar gemaakt.`
      : "De bewaartermijn is nog niet ingegaan (de brondatum ontbreekt); het stuk mag nog niet worden vernietigd of onleesbaar gemaakt.");
  }
}

const vandaag = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Amsterdam" });

// ---------------------------------------------------------------------------
// Vernietigen
// ---------------------------------------------------------------------------

interface Wijze {
  soort: "persoonlijk" | "vernietiging" | "overbrenging";
  lijst?: string;
  archiefdienst?: string;
  kenmerk?: string;
}

/** Het hele stuk: alleen de identificatie en de markering blijven. Roept de toetsen niet zelf aan. */
async function vernietigObject(c: Client, m: Middelen, gemeente: string, actor: Actor, rij: Rij, wijze: Wijze): Promise<ObjectMetStaat> {
  const id = rij.identificatie;
  if (rij.legal_hold) throw LEGAL_HOLD();
  const sleutels = await opslagsleutels(c, id);
  const versies = (await c.query("SELECT count(*)::int AS n FROM versies WHERE object = $1", [id])).rows[0].n as number;
  const deelsleutels = (await c.query("SELECT categorie FROM pii_sleutels WHERE object = $1 AND vernietigd IS NULL", [id])).rows.map((x) => x.categorie as string);

  await schermLogboekAf(c, id, wijze.soort === "persoonlijk");
  for (const t of ["pii_register", "pii_sleutels", "wijzigingsvoorstellen", "integriteitscontroles", "weergaven", "versies"]) {
    await c.query(`DELETE FROM ${t} WHERE object = $1`, [id]);
  }
  const vernietiging = {
    soort: wijze.soort,
    ...(wijze.lijst ? { lijst: wijze.lijst } : {}),
    ...(wijze.archiefdienst ? { archiefdienst: wijze.archiefdienst } : {}),
    ...(wijze.kenmerk ? { kenmerk: wijze.kenmerk } : {}),
  };
  const g = await legGebeurtenisVast(c, gemeente, wijze.soort === "overbrenging" ? "object.overgebracht" : "object.vernietigd", id, actor, {
    ...vernietiging,
    versies,
    // Voor de worker: wat uit de opslag moet (alleen sleutels, geen inhoud).
    opslag: sleutels,
  });
  await c.query(
    `UPDATE objecten SET metadata = '{}'::jsonb, classificatie = NULL, statusdata = '{}'::jsonb, sleutel_verpakt = NULL,
            onleesbaar_gemaakt = coalesce(onleesbaar_gemaakt, $2), vernietigd = $2, vernietiging = $3,
            laatste_volgnummer = $4, ppl_werk = 0, pii_tot_versie = NULL
      WHERE identificatie = $1`,
    [id, g.tijdstip, vernietiging, g.volgnummer],
  );
  await zetInOutbox(c, gemeente, g.volgnummer, "opruimen");
  await zetInOutbox(c, gemeente, g.volgnummer, "zoekindex");
  // Als laatste, binnen de transactie: lukt dit niet, dan blijft alles zoals het was.
  if (m.sleutelbeheer) {
    for (const deel of deelsleutels) await m.sleutelbeheer.vernietigDeel(gemeente, id, `pii-${deel}` as "pii-c1" | "pii-c2" | "pii-c3");
    if (rij.versleuteld && rij.sleutel_verpakt) await m.sleutelbeheer.vernietig(gemeente, id);
  }
  return leesObject(c, id);
}

/** Een persoonlijk stuk, door de maker. */
export async function vernietigPersoonlijk(c: Client, m: Middelen, gemeente: string, actor: Actor, id: string): Promise<ObjectMetStaat> {
  const rij = await vergrendelRij(c, id);
  if (rij.aard !== "persoonlijk") {
    throw new PlatformFout(409, "zakelijk-via-lijst", "Een zakelijk stuk vernietig je niet zelf: dat gaat via een vernietigingslijst van informatiebeheer, na de bewaartermijn.");
  }
  if (rij.aangemaakt_door !== actor.sub) throw new PlatformFout(404, "object-onbekend", "Dit object bestaat niet.");
  if (!(await leesInstellingen(c, gemeente)).persoonlijkVernietigen) {
    throw new PlatformFout(403, "uitgezet", "Persoonlijke stukken vernietigen is in deze gemeente uitgezet; vraag het informatiebeheer.");
  }
  return vernietigObject(c, m, gemeente, actor, rij, { soort: "persoonlijk" });
}

/** Eén versie van een persoonlijk stuk, door de maker. Nummer en tijdstip blijven. */
export async function vernietigVersie(c: Client, m: Middelen, gemeente: string, actor: Actor, id: string, nummer: number): Promise<ObjectMetStaat> {
  const rij = await vergrendelRij(c, id);
  if (rij.aard !== "persoonlijk") {
    throw new PlatformFout(409, "zakelijk-versie", "Bij een zakelijk stuk zijn de versies het archiefbescheid: een fout herstel je met een nieuwe versie, niet door een versie te vernietigen.");
  }
  if (rij.aangemaakt_door !== actor.sub) throw new PlatformFout(404, "object-onbekend", "Dit object bestaat niet.");
  if (!(await leesInstellingen(c, gemeente)).persoonlijkeVersieVernietigen) {
    throw new PlatformFout(403, "uitgezet", "Een versie van een persoonlijk stuk vernietigen is in deze gemeente uitgezet; vraag het informatiebeheer.");
  }
  if (rij.legal_hold) throw LEGAL_HOLD();
  const v = await c.query("SELECT vernietigd FROM versies WHERE object = $1 AND nummer = $2", [id, nummer]);
  if (!v.rowCount) throw new PlatformFout(404, "versie-onbekend", "Deze versie bestaat niet.");
  if (v.rows[0].vernietigd) throw new PlatformFout(410, "versie-vernietigd", "Deze versie is al vernietigd.");
  const over = (await c.query("SELECT count(*)::int AS n FROM versies WHERE object = $1 AND vernietigd IS NULL", [id])).rows[0].n as number;
  if (over <= 1) throw new PlatformFout(409, "laatste-versie", "Dit is de enige versie die er nog is: vernietig dan het hele stuk.");
  const sleutels = await opslagsleutels(c, id, nummer);
  await c.query("DELETE FROM weergaven WHERE object = $1 AND nummer = $2", [id, nummer]);
  await c.query("DELETE FROM integriteitscontroles WHERE object = $1 AND nummer = $2", [id, nummer]);
  const g = await legGebeurtenisVast(c, gemeente, "versie.vernietigd", id, actor, { nummer, opslag: sleutels });
  await c.query(
    "UPDATE versies SET vernietigd = $3, sha256 = '', grootte = 0, opslagsleutel = '', vergelijk_sha256 = NULL, omgeving = NULL WHERE object = $1 AND nummer = $2",
    [id, nummer, g.tijdstip],
  );
  await c.query("UPDATE objecten SET laatste_volgnummer = $2 WHERE identificatie = $1", [id, g.volgnummer]);
  await zetInOutbox(c, gemeente, g.volgnummer, "opruimen");
  return leesObject(c, id);
}

// ---------------------------------------------------------------------------
// Legal hold
// ---------------------------------------------------------------------------

export async function zetLegalHold(c: Client, gemeente: string, actor: Actor, id: string, aan: boolean, reden: string): Promise<ObjectMetStaat> {
  eisBeheerder(actor);
  const rij = await vergrendelRij(c, id);
  if (!!rij.legal_hold === aan) return leesObject(c, id);
  const g = await legGebeurtenisVast(c, gemeente, aan ? "legalhold.gezet" : "legalhold.opgeheven", id, actor, { reden });
  await c.query("UPDATE objecten SET legal_hold = $2, laatste_volgnummer = $3 WHERE identificatie = $1", [id, aan ? g.tijdstip : null, g.volgnummer]);
  await zetInOutbox(c, gemeente, g.volgnummer, "opslagbescherming");
  return leesObject(c, id);
}

// ---------------------------------------------------------------------------
// Vernietigingslijsten
// ---------------------------------------------------------------------------

type Soort = "vernietiging" | "overbrenging";

/** Wat nu vernietigd (of overgebracht) mag worden en nog niet op een open lijst staat. */
export async function kandidaten(c: Client, actor: Actor, soort: Soort): Promise<Vernietigingsregel[]> {
  eisBeheerder(actor);
  const r = await c.query(
    `SELECT identificatie FROM objecten o
      WHERE o.aard = 'zakelijk' AND o.vernietigd IS NULL AND o.legal_hold IS NULL AND o.classificatie IS NOT NULL
        -- Wat in een map, dossier of zaak zit, gaat mee met die aggregatie.
        AND o.onderdeel_van IS NULL
        AND NOT EXISTS (SELECT 1 FROM vernietigingsregels r JOIN vernietigingslijsten l ON l.id = r.lijst
                         WHERE r.object = o.identificatie AND l.status IN ('concept', 'goedgekeurd'))
      ORDER BY o.aangemaakt LIMIT 2000`,
  );
  const uit: Vernietigingsregel[] = [];
  for (const { identificatie } of r.rows) {
    const regel = await regelVoor(c, identificatie, soort);
    if (regel) uit.push(regel);
  }
  return uit;
}

/** De regel voor een stuk als het nu op een lijst van deze soort mag; anders null. */
async function regelVoor(c: Client, id: string, soort: Soort): Promise<Vernietigingsregel | null> {
  const o = await leesObject(c, id);
  if (o.aard === "persoonlijk" || o.vernietigd || o.legalHold || !o.bewaren) return null;
  if (await inLopendWooVerzoek(c, id)) return null;
  const b = o.bewaren;
  if (soort === "vernietiging" && !(b.waardering === "vernietigen" && b.archiefactiedatum && b.archiefactiedatum <= vandaag())) return null;
  if (soort === "overbrenging" && b.waardering !== "blijvend-bewaren") return null;
  const type = await leesObjecttype(c, o.objecttype.naam, o.objecttype.versie).catch(() => null);
  let titel = type ? (rolWaarden(type.schema, o.metadata).titel ?? null) : null;
  if (o.aggregatie) {
    // Alles erin moet mee kunnen: geen legal hold, en wie afwijkt, ook nu aan de beurt voor dezelfde soort.
    const onder = await nakomelingen(c, id);
    for (const x of onder) {
      const d = await leesObject(c, x);
      if (d.vernietigd) continue;
      if (d.legalHold || !d.bewaren) return null;
      if (soort === "vernietiging" && !(d.bewaren.waardering === "vernietigen" && d.bewaren.archiefactiedatum && d.bewaren.archiefactiedatum <= vandaag())) return null;
      if (soort === "overbrenging" && d.bewaren.waardering !== "blijvend-bewaren") return null;
    }
    titel = `${titel ?? o.aggregatie} (${o.aggregatie}, ${onder.length} ${onder.length === 1 ? "onderdeel" : "onderdelen"})`;
  }
  return {
    object: id,
    objecttype: o.objecttype.naam,
    titel: typeof titel === "string" ? titel : null,
    resultaat: b.resultaat,
    klasse: b.klasse,
    waardering: b.waardering,
    archiefactiedatum: b.archiefactiedatum ?? null,
  };
}

export async function maakLijst(
  c: Client,
  gemeente: string,
  actor: Actor,
  vraag: { soort: Soort; objecten: string[]; toelichting?: string },
): Promise<Vernietigingslijst> {
  eisBeheerder(actor);
  const ids = [...new Set(vraag.objecten)];
  if (!ids.length) throw new PlatformFout(400, "lijst-leeg", "Kies ten minste één stuk.");
  const mogelijk = new Map((await kandidaten(c, actor, vraag.soort)).map((x) => [x.object, x]));
  const niet = ids.filter((x) => !mogelijk.has(x));
  if (niet.length) {
    throw new PlatformFout(409, "geen-kandidaat", `${niet.length} stuk(ken) mogen nu niet op deze lijst (bewaartermijn, waardering, legal hold, of al op een andere lijst).`, { objecten: niet });
  }
  const id = randomUUID();
  await c.query(
    "INSERT INTO vernietigingslijsten (id, gemeente, soort, toelichting, opgesteld_door) VALUES ($1, $2, $3, $4, $5)",
    [id, gemeente, vraag.soort, vraag.toelichting ?? null, { sub: actor.sub, naam: actor.naam }],
  );
  for (const x of ids) {
    const r = mogelijk.get(x)!;
    await c.query(
      `INSERT INTO vernietigingsregels (lijst, gemeente, object, objecttype, titel, resultaat, klasse, waardering, archiefactiedatum)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, gemeente, x, r.objecttype, r.titel, r.resultaat, r.klasse, r.waardering, r.archiefactiedatum],
    );
  }
  await legGebeurtenisVast(c, gemeente, "vernietigingslijst.opgesteld", null, actor, { lijst: id, soort: vraag.soort, aantal: ids.length });
  return leesLijst(c, id);
}

function naarLijst(l: Record<string, any>, regels: Record<string, any>[]): Vernietigingslijst {
  const d = (x: Date | null) => (x ? x.toISOString() : null);
  return {
    id: l.id,
    soort: l.soort,
    status: l.status,
    toelichting: l.toelichting,
    opgesteld: l.opgesteld.toISOString(),
    opgesteldDoor: l.opgesteld_door,
    beoordeeld: d(l.beoordeeld),
    beoordeeldDoor: l.beoordeeld_door,
    beoordeling: l.beoordeling,
    uitgevoerd: d(l.uitgevoerd),
    archiefdienst: l.archiefdienst,
    kenmerk: l.kenmerk,
    regels: regels.map((r) => ({
      object: r.object,
      objecttype: r.objecttype,
      titel: r.titel,
      resultaat: r.resultaat,
      klasse: r.klasse,
      waardering: r.waardering,
      archiefactiedatum: r.archiefactiedatum ? new Date(r.archiefactiedatum).toLocaleDateString("sv-SE") : null,
      uitkomst: r.uitkomst,
      reden: r.reden,
      op: d(r.op),
    })),
  };
}

export async function leesLijst(c: Client, id: string): Promise<Vernietigingslijst> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new PlatformFout(404, "lijst-onbekend", "Deze lijst bestaat niet.");
  const l = await c.query("SELECT * FROM vernietigingslijsten WHERE id = $1", [id]);
  if (!l.rowCount) throw new PlatformFout(404, "lijst-onbekend", "Deze lijst bestaat niet.");
  const r = await c.query("SELECT * FROM vernietigingsregels WHERE lijst = $1 ORDER BY objecttype, object", [id]);
  return naarLijst(l.rows[0], r.rows);
}

export async function leesLijsten(c: Client, actor: Actor): Promise<Vernietigingslijst[]> {
  eisBeheerder(actor);
  const l = await c.query("SELECT * FROM vernietigingslijsten ORDER BY opgesteld DESC LIMIT 200");
  const uit: Vernietigingslijst[] = [];
  for (const x of l.rows) {
    const r = await c.query("SELECT * FROM vernietigingsregels WHERE lijst = $1 ORDER BY objecttype, object", [x.id]);
    uit.push(naarLijst(x, r.rows));
  }
  return uit;
}

async function vergrendelLijst(c: Client, id: string): Promise<Record<string, any>> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new PlatformFout(404, "lijst-onbekend", "Deze lijst bestaat niet.");
  const l = await c.query("SELECT * FROM vernietigingslijsten WHERE id = $1 FOR UPDATE", [id]);
  if (!l.rowCount) throw new PlatformFout(404, "lijst-onbekend", "Deze lijst bestaat niet.");
  return l.rows[0];
}

export async function beoordeelLijst(
  c: Client,
  gemeente: string,
  actor: Actor,
  id: string,
  vraag: { besluit: "goedkeuren" | "afwijzen"; toelichting?: string },
): Promise<Vernietigingslijst> {
  eisBeheerder(actor);
  const l = await vergrendelLijst(c, id);
  if (l.status !== "concept") throw new PlatformFout(409, "lijst-beoordeeld", "Deze lijst is al beoordeeld.");
  if ((await leesInstellingen(c, gemeente)).vierOgen && l.opgesteld_door?.sub === actor.sub) {
    throw new PlatformFout(403, "vier-ogen", "Een ander dan wie de lijst opstelde, keurt haar goed of af (vier-ogenprincipe).");
  }
  const status = vraag.besluit === "goedkeuren" ? "goedgekeurd" : "afgewezen";
  await c.query("UPDATE vernietigingslijsten SET status = $2, beoordeeld = now(), beoordeeld_door = $3, beoordeling = $4 WHERE id = $1", [
    id,
    status,
    { sub: actor.sub, naam: actor.naam },
    vraag.toelichting ?? null,
  ]);
  await legGebeurtenisVast(c, gemeente, status === "goedgekeurd" ? "vernietigingslijst.goedgekeurd" : "vernietigingslijst.afgewezen", null, actor, { lijst: id });
  return leesLijst(c, id);
}

/**
 * Een goedgekeurde lijst uitvoeren. Elk stuk wordt opnieuw getoetst (er kan
 * intussen een legal hold op staan); wat niet mag, wordt overgeslagen met de
 * reden. Bij overbrenging: de bevestiging dat de archiefdienst de stukken
 * heeft ontvangen (archiefdienst en kenmerk), pas dan gaat de eigen kopie weg.
 */
export async function voerLijstUit(
  c: Client,
  m: Middelen,
  gemeente: string,
  actor: Actor,
  id: string,
  vraag: { archiefdienst?: string; kenmerk?: string },
): Promise<Vernietigingslijst> {
  eisBeheerder(actor);
  const l = await vergrendelLijst(c, id);
  if (l.status !== "goedgekeurd") throw new PlatformFout(409, "lijst-niet-goedgekeurd", "Alleen een goedgekeurde lijst kan worden uitgevoerd.");
  if (l.soort === "overbrenging" && (!vraag.archiefdienst || !vraag.kenmerk)) {
    throw new PlatformFout(400, "overbrenging-onbevestigd", "Geef de archiefdienst en het kenmerk van de overbrenging: daarmee bevestig je dat de stukken zijn ontvangen.");
  }
  const regels = await c.query("SELECT object FROM vernietigingsregels WHERE lijst = $1 ORDER BY object", [id]);
  let gedaan = 0;
  let overgeslagen = 0;
  for (const { object } of regels.rows) {
    await c.query("SAVEPOINT regel");
    try {
      const rij = await vergrendelRij(c, object);
      if (!(await regelVoor(c, object, l.soort))) {
        throw new PlatformFout(409, "geen-kandidaat", rij.legal_hold ? "Legal hold." : "Mag niet meer op deze lijst (classificatie of bewaartermijn gewijzigd).");
      }
      const wijze: Wijze = {
        soort: l.soort,
        lijst: id,
        ...(l.soort === "overbrenging" ? { archiefdienst: vraag.archiefdienst, kenmerk: vraag.kenmerk } : {}),
      };
      // Een aggregatie: eerst alles erin (het diepst eerst), dan de aggregatie zelf.
      for (const x of await nakomelingen(c, object)) {
        if ((await c.query("SELECT 1 FROM objecten WHERE identificatie = $1 AND vernietigd IS NOT NULL", [x])).rowCount) continue;
        await vernietigObject(c, m, gemeente, actor, await vergrendelRij(c, x), wijze);
      }
      await vernietigObject(c, m, gemeente, actor, rij, wijze);
      // De titel stond er om het stuk te herkennen; in de verklaring hoort hij niet.
      await c.query("UPDATE vernietigingsregels SET titel = NULL, uitkomst = $3, op = now() WHERE lijst = $1 AND object = $2", [
        id,
        object,
        l.soort === "overbrenging" ? "overgebracht" : "vernietigd",
      ]);
      await c.query("RELEASE SAVEPOINT regel");
      gedaan++;
    } catch (e) {
      await c.query("ROLLBACK TO SAVEPOINT regel");
      const reden = e instanceof PlatformFout ? e.message : "Fout bij uitvoeren.";
      await c.query("UPDATE vernietigingsregels SET titel = NULL, uitkomst = 'overgeslagen', reden = $3, op = now() WHERE lijst = $1 AND object = $2", [
        id,
        object,
        reden.slice(0, 500),
      ]);
      overgeslagen++;
    }
  }
  await c.query("UPDATE vernietigingslijsten SET status = 'uitgevoerd', uitgevoerd = now(), archiefdienst = $2, kenmerk = $3 WHERE id = $1", [
    id,
    vraag.archiefdienst ?? null,
    vraag.kenmerk ?? null,
  ]);
  await legGebeurtenisVast(c, gemeente, "vernietigingslijst.uitgevoerd", null, actor, { lijst: id, soort: l.soort, gedaan, overgeslagen });
  return leesLijst(c, id);
}
