/**
 * Procedures, taken en werkgroepen (OA-ontwerp woo, fase 1).
 *
 * Een procedure is de behandeling van een dossier met een eigen proces; de
 * eerste soort is het Woo-verzoek. Het platform houdt de stand bij en rekent
 * de termijn uit (oa-contract wooTermijn); wie wat mag:
 *
 * - Lezen: iedere medewerker van de gemeente (zakelijke stukken zijn voor
 *   iedereen van de gemeente), en de beheerder via het portaal.
 * - De procedure wijzigen (stap, verdagen, opschorten, besluit, afronden):
 *   de coördinator, de behandelaar, wie haar startte, of een beheerder.
 * - Een taak toewijzen: iedere medewerker die de procedure of het object ziet.
 * - Een taak afhandelen: wie haar heeft (ook via een werkgroep), wie haar gaf,
 *   de coördinator of behandelaar van de procedure, of een beheerder.
 * Elke wijziging komt in het logboek van de procedure.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient as Client } from "pg";
import {
  PROCEDURES,
  TAAKNAAM,
  TAAKSOORTEN,
  TAAKSTATUSSEN,
  stapNaam,
  vandaagInNederland,
  wooTermijn,
  type Actor,
  type Opschorting,
  type Persoonsverwijzing,
  type Procedure,
  type ProcedureDetail,
  type Proceduresoort,
  type Taak,
  type Taaksoort,
  type Taakstatus,
  type Werkgroep,
} from "@digitaalgemeengoed/oa-contract";
import { inGemeente } from "./db.js";
import { PlatformFout, toetsToegang } from "./objecten.js";
import { naToestemming } from "./openbaarmaking.js";

type Context = { gemeente: string; actor: Actor };

const ID = /^[0-9a-f-]{36}$/i;
const DATUM = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } as const;
const PERSOON = { type: ["object", "null"], required: ["sub"], additionalProperties: false, properties: { sub: { type: "string", maxLength: 200 }, naam: { type: "string", maxLength: 200 } } } as const;

const persoon = (a: Actor): Persoonsverwijzing => ({ sub: a.sub, ...(a.naam ? { naam: a.naam } : {}) });

// ---------------------------------------------------------------------------
// Medewerkers die de assistent gebruikten
// ---------------------------------------------------------------------------

const gezien = new Map<string, number>();

/** Onthoud wie de assistent gebruikt (hoogstens eens per uur per persoon), om een taak aan toe te wijzen. */
export function merkOp(gemeente: string, actor: Actor): void {
  if (!actor.sub || actor.sub.startsWith("oa-beheer:")) return;
  const k = `${gemeente}\u0000${actor.sub}`;
  const nu = Date.now();
  if ((gezien.get(k) ?? 0) > nu - 3_600_000) return;
  gezien.set(k, nu);
  void inGemeente(gemeente, (c) =>
    c.query(
      `INSERT INTO medewerkers_gezien (gemeente, sub, naam) VALUES ($1, $2, $3)
       ON CONFLICT (gemeente, sub) DO UPDATE SET naam = COALESCE(EXCLUDED.naam, medewerkers_gezien.naam), laatst = now()`,
      [gemeente, actor.sub, actor.naam ?? null],
    ),
  ).catch(() => gezien.delete(k));
}

// ---------------------------------------------------------------------------
// Lezen
// ---------------------------------------------------------------------------

const PROCEDURE_SQL = `
  SELECT p.*, COALESCE(o.metadata->>'naam', o.metadata->>'titel') AS dossier_titel,
         (SELECT count(*) FROM taken t WHERE t.procedure = p.id AND t.status IN ('open', 'bezig'))::int AS taken_open,
         (SELECT count(*) FROM taken t WHERE t.procedure = p.id AND t.status = 'afgerond')::int AS taken_klaar
    FROM procedures p JOIN objecten o ON o.identificatie = p.dossier`;

function datumTekst(d: unknown): string | null {
  if (!d) return null;
  if (d instanceof Date) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return String(d).slice(0, 10);
}

function naarProcedure(r: Record<string, unknown>, vandaag = vandaagInNederland()): Procedure {
  const opschortingen = (r.opschortingen as Opschorting[]) ?? [];
  const ontvangen = datumTekst(r.ontvangen)!;
  const besloten = datumTekst(r.besloten);
  return {
    id: r.id as string,
    soort: r.soort as Proceduresoort,
    dossier: r.dossier as string,
    dossierTitel: (r.dossier_titel as string) ?? undefined,
    kenmerk: (r.kenmerk as string) ?? null,
    onderwerp: (r.onderwerp as string) ?? null,
    ontvangen,
    stap: r.stap as string,
    verdaagd: r.verdaagd as boolean,
    verdaagdReden: (r.verdaagd_reden as string) ?? null,
    opschortingen,
    besloten,
    afgerond: r.afgerond ? (r.afgerond as Date).toISOString() : null,
    coordinator: (r.coordinator as Persoonsverwijzing) ?? null,
    behandelaar: (r.behandelaar as Persoonsverwijzing) ?? null,
    aangemaakt: (r.aangemaakt as Date).toISOString(),
    aangemaaktDoor: r.aangemaakt_door as Persoonsverwijzing,
    termijn: wooTermijn({ ontvangen, verdaagd: r.verdaagd as boolean, opschortingen, besloten }, vandaag),
    takenOpen: (r.taken_open as number) ?? 0,
    takenKlaar: (r.taken_klaar as number) ?? 0,
  };
}

function naarTaak(r: Record<string, unknown>): Taak {
  return {
    id: r.id as string,
    procedure: (r.procedure as string) ?? null,
    object: (r.object as string) ?? null,
    objectTitel: (r.object_titel as string) ?? null,
    soort: r.soort as Taaksoort,
    titel: r.titel as string,
    toelichting: (r.toelichting as string) ?? null,
    aan: { soort: r.aan_soort as "medewerker" | "werkgroep", id: r.aan as string, ...(r.aan_naam ? { naam: r.aan_naam as string } : {}) },
    deadline: datumTekst(r.deadline),
    status: r.status as Taakstatus,
    aangemaakt: (r.aangemaakt as Date).toISOString(),
    aangemaaktDoor: r.aangemaakt_door as Persoonsverwijzing,
    afgehandeld: r.afgehandeld ? (r.afgehandeld as Date).toISOString() : null,
    afgehandeldDoor: (r.afgehandeld_door as Persoonsverwijzing) ?? null,
    uitkomst: (r.uitkomst as string) ?? null,
    ...(r.procedure_kenmerk !== undefined ? { procedureKenmerk: (r.procedure_kenmerk as string) ?? null } : {}),
  };
}

const TAAK_SQL = `
  SELECT t.*, COALESCE(o.metadata->>'titel', o.metadata->>'naam') AS object_titel
    FROM taken t LEFT JOIN objecten o ON o.identificatie = t.object`;

export async function lijstProcedures(c: Client, status: "open" | "alle"): Promise<Procedure[]> {
  const r = await c.query(`${PROCEDURE_SQL} ${status === "open" ? "WHERE p.afgerond IS NULL" : ""} ORDER BY p.ontvangen, p.aangemaakt`);
  const vandaag = vandaagInNederland();
  return r.rows.map((x) => naarProcedure(x, vandaag)).sort((a, b) => (a.afgerond ? 1 : 0) - (b.afgerond ? 1 : 0) || a.termijn.dagenOver - b.termijn.dagenOver);
}

export async function leesProcedure(c: Client, id: string): Promise<ProcedureDetail> {
  if (!ID.test(id)) throw new PlatformFout(404, "procedure-onbekend", "Deze procedure bestaat niet.");
  const r = await c.query(`${PROCEDURE_SQL} WHERE p.id = $1`, [id]);
  if (!r.rowCount) throw new PlatformFout(404, "procedure-onbekend", "Deze procedure bestaat niet.");
  const taken = await c.query(`${TAAK_SQL} WHERE t.procedure = $1 ORDER BY t.status IN ('open', 'bezig') DESC, t.deadline NULLS LAST, t.aangemaakt`, [id]);
  const log = await c.query("SELECT op, door, soort, tekst FROM procedurelog WHERE procedure = $1 ORDER BY op DESC, id DESC LIMIT 200", [id]);
  return {
    ...naarProcedure(r.rows[0]),
    taken: taken.rows.map(naarTaak),
    logboek: log.rows.map((l) => ({ op: (l.op as Date).toISOString(), door: l.door, soort: l.soort, tekst: l.tekst })),
  };
}

/** De lopende (of laatste) procedure van een dossier, of van het dossier waar het object (dieper) in zit. */
export async function procedureVan(c: Client, object: string): Promise<ProcedureDetail | null> {
  const r = await c.query(
    `WITH RECURSIVE keten(id, diepte) AS (
       SELECT $1::uuid, 0
       UNION ALL
       SELECT o.onderdeel_van, k.diepte + 1 FROM objecten o JOIN keten k ON o.identificatie = k.id
        WHERE o.onderdeel_van IS NOT NULL AND k.diepte < 20)
     SELECT p.id FROM keten k JOIN procedures p ON p.dossier = k.id
      ORDER BY k.diepte, (p.afgerond IS NULL) DESC, p.aangemaakt DESC LIMIT 1`,
    [object],
  );
  return r.rowCount ? leesProcedure(c, r.rows[0].id) : null;
}

/** Taken voor deze medewerker (op naam of via een werkgroep), open of bezig. */
export async function takenVoor(c: Client, actor: Actor): Promise<Taak[]> {
  const r = await c.query(
    `${TAAK_SQL.replace("FROM taken t", ", p.kenmerk AS procedure_kenmerk, p.ontvangen AS p_ontvangen, p.verdaagd AS p_verdaagd, p.opschortingen AS p_opschortingen, p.besloten AS p_besloten FROM taken t LEFT JOIN procedures p ON p.id = t.procedure")}
      WHERE t.status IN ('open', 'bezig')
        AND ((t.aan_soort = 'medewerker' AND t.aan = $1)
          OR (t.aan_soort = 'werkgroep' AND t.aan IN (SELECT id::text FROM werkgroepen WHERE vervallen IS NULL AND leden @> jsonb_build_array(jsonb_build_object('sub', $1::text)))))
      ORDER BY t.deadline NULLS LAST, t.aangemaakt`,
    [actor.sub],
  );
  const vandaag = vandaagInNederland();
  return r.rows.map((x) => ({
    ...naarTaak(x),
    procedureUiterlijk: x.p_ontvangen
      ? wooTermijn({ ontvangen: datumTekst(x.p_ontvangen)!, verdaagd: x.p_verdaagd, opschortingen: x.p_opschortingen ?? [], besloten: datumTekst(x.p_besloten) }, vandaag).uiterlijk
      : null,
  }));
}

export async function takenVan(c: Client, object: string): Promise<Taak[]> {
  const r = await c.query(`${TAAK_SQL} WHERE t.object = $1 ORDER BY t.status IN ('open', 'bezig') DESC, t.aangemaakt DESC`, [object]);
  return r.rows.map(naarTaak);
}

export async function werkgroepen(c: Client, ookVervallen = false): Promise<Werkgroep[]> {
  const r = await c.query(`SELECT id, naam, omschrijving, leden FROM werkgroepen ${ookVervallen ? "" : "WHERE vervallen IS NULL"} ORDER BY naam`);
  return r.rows.map((w) => ({ id: w.id, naam: w.naam, omschrijving: w.omschrijving ?? null, leden: w.leden ?? [] }));
}

export async function medewerkers(c: Client): Promise<Persoonsverwijzing[]> {
  const r = await c.query("SELECT sub, naam FROM medewerkers_gezien ORDER BY naam NULLS LAST, sub LIMIT 2000");
  return r.rows.map((m) => ({ sub: m.sub, ...(m.naam ? { naam: m.naam } : {}) }));
}

// ---------------------------------------------------------------------------
// Wijzigen
// ---------------------------------------------------------------------------

async function log(c: Client, gemeente: string, procedure: string, actor: Actor, soort: string, tekst: string) {
  await c.query("INSERT INTO procedurelog (procedure, gemeente, door, soort, tekst) VALUES ($1, $2, $3, $4, $5)", [procedure, gemeente, persoon(actor), soort, tekst.slice(0, 2000)]);
}

async function rijVan(c: Client, id: string): Promise<Record<string, unknown>> {
  if (!ID.test(id)) throw new PlatformFout(404, "procedure-onbekend", "Deze procedure bestaat niet.");
  const r = await c.query("SELECT * FROM procedures WHERE id = $1 FOR UPDATE", [id]);
  if (!r.rowCount) throw new PlatformFout(404, "procedure-onbekend", "Deze procedure bestaat niet.");
  return r.rows[0];
}

function magProcedureWijzigen(p: Record<string, unknown>, actor: Actor) {
  const subs = [(p.coordinator as Persoonsverwijzing | null)?.sub, (p.behandelaar as Persoonsverwijzing | null)?.sub, (p.aangemaakt_door as Persoonsverwijzing).sub];
  if (actor.beheerder || subs.includes(actor.sub)) return;
  throw new PlatformFout(403, "geen-behandelaar", "Alleen de coördinator, de behandelaar of wie de behandeling startte, kan dit wijzigen.");
}

function nietAfgerond(p: Record<string, unknown>) {
  if (p.afgerond) throw new PlatformFout(409, "procedure-afgerond", "Deze behandeling is afgerond.");
}

export interface NieuweProcedure {
  dossier: string;
  soort?: Proceduresoort;
  ontvangen: string;
  kenmerk?: string;
  onderwerp?: string;
  coordinator?: Persoonsverwijzing | null;
  behandelaar?: Persoonsverwijzing | null;
}

export async function startProcedure(c: Client, gemeente: string, actor: Actor, n: NieuweProcedure): Promise<ProcedureDetail> {
  if (n.ontvangen > vandaagInNederland()) throw new PlatformFout(400, "ontvangen-in-toekomst", "De datum van ontvangst ligt in de toekomst.");
  await toetsToegang(c, n.dossier, actor);
  const o = await c.query("SELECT aggregatie, vernietigd FROM objecten WHERE identificatie = $1", [n.dossier]);
  if (o.rows[0]?.aggregatie !== "dossier") throw new PlatformFout(409, "geen-dossier", "Een behandeling hoort bij een dossier. Leg de map eerst vast als dossier.");
  if (o.rows[0].vernietigd) throw new PlatformFout(409, "dossier-vernietigd", "Dit dossier is vernietigd of overgebracht.");
  const al = await c.query("SELECT 1 FROM procedures WHERE dossier = $1 AND afgerond IS NULL", [n.dossier]);
  if (al.rowCount) throw new PlatformFout(409, "procedure-loopt", "Voor dit dossier loopt al een behandeling.");
  const soort = n.soort ?? "woo-verzoek";
  const id = randomUUID();
  await c.query(
    `INSERT INTO procedures (id, gemeente, soort, dossier, kenmerk, onderwerp, ontvangen, stap, coordinator, behandelaar, aangemaakt_door)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [id, gemeente, soort, n.dossier, n.kenmerk || null, n.onderwerp || null, n.ontvangen, PROCEDURES[soort].stappen[0]!.id, n.coordinator ?? persoon(actor), n.behandelaar ?? null, persoon(actor)],
  );
  await log(c, gemeente, id, actor, "gestart", `${PROCEDURES[soort].naam} gestart; ontvangen op ${n.ontvangen}.`);
  return leesProcedure(c, id);
}

export type Procedureactie =
  | { actie: "stap"; stap: string }
  | { actie: "verdagen"; reden: string }
  | { actie: "opschorten"; van: string; reden?: string }
  | { actie: "hervatten"; tot: string }
  | { actie: "besluit"; datum: string }
  | { actie: "afronden" }
  | { actie: "wijzigen"; kenmerk?: string | null; onderwerp?: string | null; ontvangen?: string; coordinator?: Persoonsverwijzing | null; behandelaar?: Persoonsverwijzing | null };

export async function wijzigProcedure(c: Client, gemeente: string, actor: Actor, id: string, a: Procedureactie): Promise<ProcedureDetail> {
  const p = await rijVan(c, id);
  magProcedureWijzigen(p, actor);
  const soort = p.soort as Proceduresoort;
  const huidig = naarProcedure(p);
  switch (a.actie) {
    case "stap": {
      nietAfgerond(p);
      if (!PROCEDURES[soort].stappen.some((s) => s.id === a.stap)) throw new PlatformFout(400, "stap-onbekend", "Deze stap bestaat niet.");
      if (a.stap === p.stap) return leesProcedure(c, id);
      await c.query("UPDATE procedures SET stap = $2, bijgewerkt = now() WHERE id = $1", [id, a.stap]);
      await log(c, gemeente, id, actor, "stap", `Stap: ${stapNaam(soort, a.stap)} (was ${stapNaam(soort, p.stap as string)}).`);
      break;
    }
    case "verdagen": {
      nietAfgerond(p);
      if (p.verdaagd) throw new PlatformFout(409, "al-verdaagd", "De beslissing is al verdaagd; dat kan maar één keer.");
      if (!huidig.termijn.kanVerdagen) throw new PlatformFout(409, "verdagen-te-laat", `Verdagen kon tot en met ${huidig.termijn.verdagenTot}.`);
      if (!a.reden?.trim()) throw new PlatformFout(400, "reden-nodig", "Geef de reden: de omvang of de gecompliceerdheid van de informatie.");
      await c.query("UPDATE procedures SET verdaagd = true, verdaagd_reden = $2, bijgewerkt = now() WHERE id = $1", [id, a.reden.trim()]);
      await log(c, gemeente, id, actor, "verdaagd", `Verdaagd met twee weken: ${a.reden.trim()}`);
      break;
    }
    case "opschorten": {
      nietAfgerond(p);
      if (huidig.opschortingen.some((o) => !o.tot)) throw new PlatformFout(409, "al-opgeschort", "De termijn staat al stil.");
      if (a.van < huidig.ontvangen) throw new PlatformFout(400, "datum-ongeldig", "De opschorting begint niet voor de ontvangst.");
      const nieuw = [...huidig.opschortingen, { van: a.van, tot: null, ...(a.reden ? { reden: a.reden.slice(0, 500) } : {}) }];
      await c.query("UPDATE procedures SET opschortingen = $2, bijgewerkt = now() WHERE id = $1", [id, JSON.stringify(nieuw)]);
      await log(c, gemeente, id, actor, "opgeschort", `Termijn opgeschort vanaf ${a.van}${a.reden ? `: ${a.reden}` : ""}.`);
      break;
    }
    case "hervatten": {
      nietAfgerond(p);
      const i = huidig.opschortingen.findIndex((o) => !o.tot);
      if (i < 0) throw new PlatformFout(409, "niet-opgeschort", "De termijn staat niet stil.");
      if (a.tot < huidig.opschortingen[i]!.van) throw new PlatformFout(400, "datum-ongeldig", "De opschorting eindigt niet voor ze begon.");
      const nieuw = huidig.opschortingen.map((o, j) => (j === i ? { ...o, tot: a.tot } : o));
      await c.query("UPDATE procedures SET opschortingen = $2, bijgewerkt = now() WHERE id = $1", [id, JSON.stringify(nieuw)]);
      await log(c, gemeente, id, actor, "hervat", `Termijn loopt weer; opgeschort tot en met ${a.tot}.`);
      break;
    }
    case "besluit": {
      nietAfgerond(p);
      if (a.datum < huidig.ontvangen) throw new PlatformFout(400, "datum-ongeldig", "Het besluit is niet voor de ontvangst.");
      await c.query("UPDATE procedures SET besloten = $2, stap = CASE WHEN stap IN ('openbaarmaken', 'afgerond') THEN stap ELSE 'besluit' END, bijgewerkt = now() WHERE id = $1", [id, a.datum]);
      await log(c, gemeente, id, actor, "besluit", `Besloten op ${a.datum}.`);
      break;
    }
    case "afronden": {
      nietAfgerond(p);
      await c.query("UPDATE procedures SET afgerond = now(), stap = 'afgerond', bijgewerkt = now() WHERE id = $1", [id]);
      const v = await c.query("UPDATE taken SET status = 'vervallen', afgehandeld = now(), afgehandeld_door = $2 WHERE procedure = $1 AND status IN ('open', 'bezig')", [id, persoon(actor)]);
      await log(c, gemeente, id, actor, "afgerond", `Behandeling afgerond${v.rowCount ? `; ${v.rowCount} open ${v.rowCount === 1 ? "taak" : "taken"} vervallen` : ""}.`);
      break;
    }
    case "wijzigen": {
      const sets: string[] = [];
      const waarden: unknown[] = [id];
      const veld = (k: string, w: unknown) => {
        waarden.push(w);
        sets.push(`${k} = $${waarden.length}`);
      };
      if (a.kenmerk !== undefined) veld("kenmerk", a.kenmerk || null);
      if (a.onderwerp !== undefined) veld("onderwerp", a.onderwerp || null);
      if (a.ontvangen !== undefined) {
        if (a.ontvangen > vandaagInNederland()) throw new PlatformFout(400, "ontvangen-in-toekomst", "De datum van ontvangst ligt in de toekomst.");
        veld("ontvangen", a.ontvangen);
      }
      if (a.coordinator !== undefined) veld("coordinator", a.coordinator ? JSON.stringify(a.coordinator) : null);
      if (a.behandelaar !== undefined) veld("behandelaar", a.behandelaar ? JSON.stringify(a.behandelaar) : null);
      if (!sets.length) return leesProcedure(c, id);
      await c.query(`UPDATE procedures SET ${sets.join(", ")}, bijgewerkt = now() WHERE id = $1`, waarden);
      const wat = [
        a.kenmerk !== undefined ? `kenmerk ${a.kenmerk || "leeg"}` : "",
        a.onderwerp !== undefined ? "onderwerp" : "",
        a.ontvangen !== undefined ? `ontvangen ${a.ontvangen}` : "",
        a.coordinator !== undefined ? `coördinator ${a.coordinator?.naam ?? a.coordinator?.sub ?? "geen"}` : "",
        a.behandelaar !== undefined ? `behandelaar ${a.behandelaar?.naam ?? a.behandelaar?.sub ?? "geen"}` : "",
      ].filter(Boolean);
      await log(c, gemeente, id, actor, "gewijzigd", `Gewijzigd: ${wat.join(", ")}.`);
      break;
    }
  }
  return leesProcedure(c, id);
}

export interface NieuweTaak {
  procedure?: string | null;
  object?: string | null;
  soort: Taaksoort;
  titel?: string;
  toelichting?: string;
  aan: { soort: "medewerker" | "werkgroep"; id: string; naam?: string };
  deadline?: string | null;
}

export async function geefTaak(c: Client, gemeente: string, actor: Actor, n: NieuweTaak): Promise<Taak> {
  if (!n.procedure && !n.object) throw new PlatformFout(400, "taak-zonder-doel", "Een taak hoort bij een behandeling, een dossier of een bestand.");
  if (n.object) await toetsToegang(c, n.object, actor);
  if (n.procedure) {
    const p = await rijVan(c, n.procedure);
    nietAfgerond(p);
  }
  let aanNaam = n.aan.naam ?? null;
  if (n.aan.soort === "werkgroep") {
    const w = ID.test(n.aan.id) ? await c.query("SELECT naam FROM werkgroepen WHERE id = $1 AND vervallen IS NULL", [n.aan.id]) : { rowCount: 0, rows: [] };
    if (!w.rowCount) throw new PlatformFout(404, "werkgroep-onbekend", "Deze werkgroep bestaat niet (meer).");
    aanNaam = w.rows[0].naam;
  } else if (!aanNaam) {
    const m = await c.query("SELECT naam FROM medewerkers_gezien WHERE sub = $1", [n.aan.id]);
    aanNaam = m.rows[0]?.naam ?? (n.aan.id === actor.sub ? (actor.naam ?? null) : null);
  }
  const id = randomUUID();
  const titel = (n.titel?.trim() || TAAKNAAM[n.soort]).slice(0, 200);
  await c.query(
    `INSERT INTO taken (id, gemeente, procedure, object, soort, titel, toelichting, aan_soort, aan, aan_naam, deadline, aangemaakt_door)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [id, gemeente, n.procedure ?? null, n.object ?? null, n.soort, titel, n.toelichting?.trim() || null, n.aan.soort, n.aan.id, aanNaam, n.deadline ?? null, persoon(actor)],
  );
  if (n.procedure) await log(c, gemeente, n.procedure, actor, "taak", `Taak "${titel}" voor ${aanNaam ?? n.aan.id}${n.deadline ? `, uiterlijk ${n.deadline}` : ""}.`);
  // De eerste taak om informatie te vergaren zet een net ontvangen verzoek door naar die stap.
  if (n.procedure && n.soort === "vergaren") {
    const s = await c.query("UPDATE procedures SET stap = 'vergaren', bijgewerkt = now() WHERE id = $1 AND stap = 'ontvangen'", [n.procedure]);
    if (s.rowCount) await log(c, gemeente, n.procedure, actor, "stap", "Stap: Informatie vergaren.");
  }
  const r = await c.query(`${TAAK_SQL} WHERE t.id = $1`, [id]);
  return naarTaak(r.rows[0]);
}

export async function handelTaakAf(c: Client, gemeente: string, actor: Actor, id: string, status: Taakstatus, uitkomst?: string): Promise<Taak> {
  if (!ID.test(id)) throw new PlatformFout(404, "taak-onbekend", "Deze taak bestaat niet.");
  const r = await c.query("SELECT t.*, p.coordinator, p.behandelaar FROM taken t LEFT JOIN procedures p ON p.id = t.procedure WHERE t.id = $1 FOR UPDATE OF t", [id]);
  if (!r.rowCount) throw new PlatformFout(404, "taak-onbekend", "Deze taak bestaat niet.");
  const t = r.rows[0];
  let mag = actor.beheerder || t.aangemaakt_door?.sub === actor.sub || t.coordinator?.sub === actor.sub || t.behandelaar?.sub === actor.sub;
  if (!mag && t.aan_soort === "medewerker") mag = t.aan === actor.sub;
  if (!mag && t.aan_soort === "werkgroep") {
    const w = await c.query("SELECT 1 FROM werkgroepen WHERE id::text = $1 AND leden @> jsonb_build_array(jsonb_build_object('sub', $2::text))", [t.aan, actor.sub]);
    mag = !!w.rowCount;
  }
  if (!mag) throw new PlatformFout(403, "niet-jouw-taak", "Deze taak staat niet op jouw naam of die van je werkgroep.");
  if (["afgerond", "geweigerd", "vervallen"].includes(t.status) && status !== "open") throw new PlatformFout(409, "taak-klaar", "Deze taak is al afgehandeld.");
  if (status === "geweigerd" && !uitkomst?.trim()) throw new PlatformFout(400, "reden-nodig", "Zeg waarom je de taak weigert.");
  // Toestemming geeft (of weigert) alleen de eigenaar zelf; wie de behandeling voert, kan het stuk wel toch opnemen.
  if (t.soort === "toestemming" && t.aan_soort === "medewerker" && (status === "afgerond" || status === "geweigerd") && t.aan !== actor.sub) {
    throw new PlatformFout(403, "alleen-eigenaar", "Toestemming geeft de eigenaar van het stuk zelf. Neem het stuk zo nodig toch op, met een reden.");
  }
  const klaar = ["afgerond", "geweigerd", "vervallen"].includes(status);
  await c.query("UPDATE taken SET status = $2, uitkomst = COALESCE($3, uitkomst), afgehandeld = $4, afgehandeld_door = $5 WHERE id = $1", [
    id,
    status,
    uitkomst?.trim() || null,
    klaar ? new Date() : null,
    klaar ? persoon(actor) : null,
  ]);
  if (t.procedure) await log(c, gemeente, t.procedure, actor, "taak", `Taak "${t.titel}": ${status}${uitkomst?.trim() ? ` (${uitkomst.trim()})` : ""}.`);
  if (t.soort === "toestemming") await naToestemming(c, gemeente, actor, id, status, uitkomst);
  const n = await c.query(`${TAAK_SQL} WHERE t.id = $1`, [id]);
  return naarTaak(n.rows[0]);
}

export async function bewaarWerkgroep(c: Client, gemeente: string, actor: Actor, id: string | null, w: { naam: string; omschrijving?: string | null; leden: Persoonsverwijzing[]; vervallen?: boolean }): Promise<Werkgroep> {
  if (!actor.beheerder) throw new PlatformFout(403, "geen-beheerder", "Werkgroepen beheert de gemeente in het beheerportaal.");
  const leden = JSON.stringify(Array.from(new Map(w.leden.map((l) => [l.sub, { sub: l.sub, ...(l.naam ? { naam: l.naam } : {}) }])).values()));
  if (id) {
    if (!ID.test(id)) throw new PlatformFout(404, "werkgroep-onbekend", "Deze werkgroep bestaat niet.");
    const r = await c.query("UPDATE werkgroepen SET naam = $2, omschrijving = $3, leden = $4, vervallen = $5 WHERE id = $1 RETURNING id", [id, w.naam, w.omschrijving ?? null, leden, w.vervallen ? new Date() : null]);
    if (!r.rowCount) throw new PlatformFout(404, "werkgroep-onbekend", "Deze werkgroep bestaat niet.");
  } else {
    id = randomUUID();
    await c.query("INSERT INTO werkgroepen (id, gemeente, naam, omschrijving, leden) VALUES ($1, $2, $3, $4, $5)", [id, gemeente, w.naam, w.omschrijving ?? null, leden]);
  }
  const r = await c.query("SELECT id, naam, omschrijving, leden FROM werkgroepen WHERE id = $1", [id]);
  return { id: r.rows[0].id, naam: r.rows[0].naam, omschrijving: r.rows[0].omschrijving, leden: r.rows[0].leden };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function procedureRoutes(app: FastifyInstance, context: (req: FastifyRequest) => Context): void {
  const met = <T>(req: FastifyRequest, werk: (c: Client, ctx: Context) => Promise<T>) => {
    const ctx = context(req);
    return inGemeente(ctx.gemeente, (c) => werk(c, ctx));
  };

  app.get<{ Querystring: { status?: "open" | "alle" } }>(
    "/procedures",
    { schema: { querystring: { type: "object", properties: { status: { enum: ["open", "alle"] } } } } },
    (req) => met(req, async (c) => ({ procedures: await lijstProcedures(c, req.query.status ?? "open") })),
  );
  app.get<{ Params: { id: string } }>("/procedures/:id", (req) => met(req, (c) => leesProcedure(c, req.params.id)));
  app.get<{ Params: { id: string } }>("/objecten/:id/procedure", (req) =>
    met(req, async (c, { actor }) => {
      await toetsToegang(c, req.params.id, actor);
      return { procedure: await procedureVan(c, req.params.id) };
    }),
  );
  app.post<{ Body: NieuweProcedure }>(
    "/procedures",
    {
      schema: {
        body: {
          type: "object",
          required: ["dossier", "ontvangen"],
          additionalProperties: false,
          properties: {
            dossier: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" },
            soort: { enum: [...Object.keys(PROCEDURES)] },
            ontvangen: DATUM,
            kenmerk: { type: "string", maxLength: 100 },
            onderwerp: { type: "string", maxLength: 500 },
            coordinator: PERSOON,
            behandelaar: PERSOON,
          },
        },
      },
    },
    async (req, antwoord) => {
      const p = await met(req, (c, { gemeente, actor }) => startProcedure(c, gemeente, actor, req.body));
      return antwoord.status(201).send(p);
    },
  );
  app.post<{ Params: { id: string; actie: string }; Body: Record<string, unknown> }>(
    "/procedures/:id/:actie",
    {
      schema: {
        params: { type: "object", properties: { actie: { enum: ["stap", "verdagen", "opschorten", "hervatten", "besluit", "afronden", "wijzigen"] } } },
        body: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: {
            stap: { type: "string", maxLength: 40 },
            reden: { type: "string", maxLength: 1000 },
            van: DATUM,
            tot: DATUM,
            datum: DATUM,
            kenmerk: { type: ["string", "null"], maxLength: 100 },
            onderwerp: { type: ["string", "null"], maxLength: 500 },
            ontvangen: DATUM,
            coordinator: PERSOON,
            behandelaar: PERSOON,
          },
        },
      },
    },
    (req) => met(req, (c, { gemeente, actor }) => wijzigProcedure(c, gemeente, actor, req.params.id, { ...(req.body ?? {}), actie: req.params.actie } as Procedureactie)),
  );

  app.get<{ Querystring: { object?: string } }>(
    "/taken",
    { schema: { querystring: { type: "object", properties: { object: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } } } },
    (req) =>
      met(req, async (c, { actor }) => {
        if (req.query.object) {
          await toetsToegang(c, req.query.object, actor);
          return { taken: await takenVan(c, req.query.object) };
        }
        return { taken: await takenVoor(c, actor) };
      }),
  );
  app.post<{ Body: NieuweTaak }>(
    "/taken",
    {
      schema: {
        body: {
          type: "object",
          required: ["soort", "aan"],
          additionalProperties: false,
          properties: {
            procedure: { type: ["string", "null"], pattern: "^[0-9a-fA-F-]{36}$" },
            object: { type: ["string", "null"], pattern: "^[0-9a-fA-F-]{36}$" },
            soort: { enum: [...TAAKSOORTEN] },
            titel: { type: "string", maxLength: 200 },
            toelichting: { type: "string", maxLength: 2000 },
            aan: {
              type: "object",
              required: ["soort", "id"],
              additionalProperties: false,
              properties: { soort: { enum: ["medewerker", "werkgroep"] }, id: { type: "string", minLength: 1, maxLength: 200 }, naam: { type: "string", maxLength: 200 } },
            },
            deadline: { anyOf: [DATUM, { type: "null" }] },
          },
        },
      },
    },
    async (req, antwoord) => antwoord.status(201).send(await met(req, (c, { gemeente, actor }) => geefTaak(c, gemeente, actor, req.body))),
  );
  app.post<{ Params: { id: string }; Body: { status: Taakstatus; uitkomst?: string } }>(
    "/taken/:id",
    {
      schema: {
        body: {
          type: "object",
          required: ["status"],
          additionalProperties: false,
          properties: { status: { enum: [...TAAKSTATUSSEN] }, uitkomst: { type: "string", maxLength: 2000 } },
        },
      },
    },
    (req) => met(req, (c, { gemeente, actor }) => handelTaakAf(c, gemeente, actor, req.params.id, req.body.status, req.body.uitkomst)),
  );

  app.get<{ Querystring: { alle?: string } }>("/werkgroepen", (req) => met(req, async (c) => ({ werkgroepen: await werkgroepen(c, req.query.alle === "1") })));
  const WERKGROEP = {
    type: "object",
    required: ["naam", "leden"],
    additionalProperties: false,
    properties: {
      naam: { type: "string", minLength: 1, maxLength: 100 },
      omschrijving: { type: ["string", "null"], maxLength: 500 },
      leden: { type: "array", maxItems: 500, items: PERSOON },
      vervallen: { type: "boolean" },
    },
  } as const;
  app.post<{ Body: { naam: string; omschrijving?: string | null; leden: Persoonsverwijzing[] } }>("/werkgroepen", { schema: { body: WERKGROEP } }, async (req, antwoord) =>
    antwoord.status(201).send(await met(req, (c, { gemeente, actor }) => bewaarWerkgroep(c, gemeente, actor, null, req.body))),
  );
  app.put<{ Params: { id: string }; Body: { naam: string; omschrijving?: string | null; leden: Persoonsverwijzing[]; vervallen?: boolean } }>(
    "/werkgroepen/:id",
    { schema: { body: WERKGROEP } },
    (req) => met(req, (c, { gemeente, actor }) => bewaarWerkgroep(c, gemeente, actor, req.params.id, req.body)),
  );
  app.get("/medewerkers", (req) => met(req, async (c) => ({ medewerkers: await medewerkers(c) })));
}
