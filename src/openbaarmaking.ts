/**
 * Woo, fase 2 (OA-ontwerp woo): de beoordeling van de stukken in een
 * Woo-dossier voor de openbaarmaking.
 *
 * - Het stuk zelf verandert niet. De gelakte versie is de geanonimiseerde
 *   weergave van de beoordeelde versie (met haar PDF/A); die legt de assistent
 *   vast met de bestaande route, hier staat de beoordeling.
 * - Per stuk: openbaar, deels openbaar (met de gelakte passages en hun
 *   weigeringsgrond), niet openbaar (met de gronden) of reeds openbaar.
 * - Een concept wordt bevestigd door een ander dan wie het maakte (vier ogen).
 * - De inventarislijst volgt uit het dossier en de beoordelingen.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient as Client } from "pg";
import {
  WOO_BEOORDELINGNAAM,
  WOO_BEOORDELINGEN,
  PII_SOORT,
  inventarisCsv,
  inventarisHtml,
  isWooGrond,
  maakInventaris,
  rolWaarden,
  type Actor,
  type Persoonsverwijzing,
  type WooDossierStuk,
  type WooStuk,
  type WooStukInvoer,
} from "@digitaalgemeengoed/oa-contract";
import { inGemeente } from "./db.js";
import { leesObjecttype, PlatformFout, toetsToegang } from "./objecten.js";

type Context = { gemeente: string; actor: Actor };
const ID = /^[0-9a-f-]{36}$/i;
const persoon = (a: Actor): Persoonsverwijzing => ({ sub: a.sub, ...(a.naam ? { naam: a.naam } : {}) });

type DossierStuk = WooDossierStuk;

async function procedureVan(c: Client, id: string, opslot = false): Promise<Record<string, unknown>> {
  if (!ID.test(id)) throw new PlatformFout(404, "procedure-onbekend", "Deze procedure bestaat niet.");
  const r = await c.query(`SELECT * FROM procedures WHERE id = $1${opslot ? " FOR UPDATE" : ""}`, [id]);
  if (!r.rowCount) throw new PlatformFout(404, "procedure-onbekend", "Deze procedure bestaat niet.");
  return r.rows[0];
}

/** De coördinator, de behandelaar, wie startte, een beheerder; of wie in deze behandeling een open taak heeft (zelf of via een werkgroep). */
async function magWerken(c: Client, p: Record<string, unknown>, actor: Actor, soorten?: string[]): Promise<boolean> {
  const subs = [(p.coordinator as Persoonsverwijzing | null)?.sub, (p.behandelaar as Persoonsverwijzing | null)?.sub, (p.aangemaakt_door as Persoonsverwijzing).sub];
  if (actor.beheerder || subs.includes(actor.sub)) return true;
  const t = await c.query(
    `SELECT 1 FROM taken t
      WHERE t.procedure = $1 AND t.status IN ('open', 'bezig') ${soorten ? "AND t.soort = ANY($3)" : ""}
        AND ((t.aan_soort = 'medewerker' AND t.aan = $2)
          OR (t.aan_soort = 'werkgroep' AND EXISTS (SELECT 1 FROM werkgroepen w WHERE w.id::text = t.aan AND w.leden @> jsonb_build_array(jsonb_build_object('sub', $2::text)))))
      LIMIT 1`,
    soorten ? [p.id, actor.sub, soorten] : [p.id, actor.sub],
  );
  return !!t.rowCount;
}

function naarStuk(r: Record<string, unknown>, titel?: string | null, laatste?: number): WooStuk {
  return {
    procedure: r.procedure as string,
    object: r.object as string,
    objectTitel: titel ?? null,
    versie: r.versie as number,
    ...(laatste !== undefined && laatste > (r.versie as number) ? { verouderd: true } : {}),
    beoordeling: r.beoordeling as WooStuk["beoordeling"],
    status: r.status as WooStuk["status"],
    passages: r.passages as WooStuk["passages"],
    keuzes: r.keuzes as WooStuk["keuzes"],
    extra: r.extra as WooStuk["extra"],
    gronden: r.gronden as string[],
    toelichting: (r.toelichting as string | null) ?? null,
    beoordeeld: (r.beoordeeld as Date).toISOString(),
    beoordeeldDoor: r.beoordeeld_door as Persoonsverwijzing,
    bevestigd: r.bevestigd ? (r.bevestigd as Date).toISOString() : null,
    bevestigdDoor: (r.bevestigd_door as Persoonsverwijzing | null) ?? null,
  };
}

/** De stukken van het dossier, ook in mappen daarin; zakelijk en niet vernietigd. */
async function stukkenIn(c: Client, dossier: string): Promise<{ id: string; type: string; typeVersie: number; metadata: Record<string, unknown> }[]> {
  const r = await c.query(
    `WITH RECURSIVE boom AS (
       SELECT identificatie FROM objecten WHERE identificatie = $1
       UNION ALL
       SELECT o.identificatie FROM objecten o JOIN boom b ON o.onderdeel_van = b.identificatie WHERE o.aggregatie IS NOT NULL
     )
     SELECT o.identificatie, o.objecttype_naam, o.objecttype_versie, o.metadata
       FROM objecten o
      WHERE o.onderdeel_van IN (SELECT identificatie FROM boom) AND o.aggregatie IS NULL AND o.vernietigd IS NULL AND o.aard = 'zakelijk'
      ORDER BY o.aangemaakt LIMIT 2000`,
    [dossier],
  );
  return r.rows.map((x) => ({ id: x.identificatie, type: x.objecttype_naam, typeVersie: x.objecttype_versie, metadata: x.metadata ?? {} }));
}

/** Verplichte velden van het schema die leeg zijn (bovenste niveau; zoals de volledigheid van een object). */
function ontbrekend(schema: Record<string, unknown>, metadata: Record<string, unknown>): string[] {
  const verplicht = (schema.required as string[] | undefined) ?? [];
  return verplicht.filter((k) => metadata[k] === undefined || metadata[k] === null || metadata[k] === "");
}

export async function lijstStukken(c: Client, procedureId: string, actor: Actor): Promise<{ stukken: DossierStuk[] }> {
  const p = await procedureVan(c, procedureId);
  await toetsToegang(c, p.dossier as string, actor);
  const stukken = await stukkenIn(c, p.dossier as string);
  const beoordeeld = new Map((await c.query("SELECT * FROM woo_stukken WHERE procedure = $1", [procedureId])).rows.map((r) => [r.object as string, r]));
  const uit: DossierStuk[] = [];
  for (const s of stukken) {
    const t = await leesObjecttype(c, s.type, s.typeVersie).catch(() => null);
    const rol = t ? rolWaarden(t.schema, s.metadata) : {};
    const titel = String(rol.titel ?? s.metadata.titel ?? s.metadata.naam ?? "(zonder titel)");
    const v = await c.query(
      `SELECT v.nummer, v.formaat, EXISTS (SELECT 1 FROM weergaven w WHERE w.object = v.object AND w.nummer = v.nummer AND w.soort = 'geanonimiseerd') AS anon
         FROM versies v WHERE v.object = $1 ORDER BY v.nummer DESC LIMIT 1`,
      [s.id],
    );
    const laatste = v.rows[0];
    const b = beoordeeld.get(s.id);
    uit.push({
      object: s.id,
      titel,
      datum: (rol.datum as string | undefined) ?? null,
      formaat: laatste?.formaat ?? null,
      versie: laatste?.nummer ?? 0,
      ontbreekt: t ? ontbrekend(t.schema, s.metadata) : [],
      geanonimiseerd: !!laatste?.anon,
      beoordeling: b ? naarStuk(b, titel, laatste?.nummer) : null,
    });
  }
  return { stukken: uit };
}

function toetsInvoer(n: WooStukInvoer): void {
  // Niet lakken is null (een lege tekst telt ook zo).
  if (n.keuzes) for (const k of Object.keys(n.keuzes)) if (n.keuzes[k] === "") n.keuzes[k] = null;
  const fout = (m: string) => new PlatformFout(400, "verzoek-ongeldig", m);
  if (!WOO_BEOORDELINGEN.includes(n.beoordeling)) throw fout("Onbekende beoordeling.");
  for (const g of n.gronden ?? []) if (!isWooGrond(g)) throw fout(`Onbekende weigeringsgrond: ${g}`);
  for (const p of n.passages ?? []) {
    if (!isWooGrond(p.grond)) throw fout(`Onbekende weigeringsgrond: ${p.grond}`);
    if (!PII_SOORT[p.soort]) throw fout(`Onbekende soort: ${p.soort}`);
  }
  for (const [k, g] of Object.entries(n.keuzes ?? {})) if (g !== null && !isWooGrond(g)) throw fout(`Onbekende weigeringsgrond bij ${k}: ${g}`);
  for (const e of n.extra ?? []) if (!isWooGrond(e.grond)) throw fout(`Onbekende weigeringsgrond: ${e.grond}`);
  if (n.beoordeling === "niet-openbaar" && !(n.gronden ?? []).length) throw fout("Bij niet openbaar hoort ten minste één weigeringsgrond.");
  if (n.beoordeling === "deels-openbaar" && !(n.passages ?? []).length && !(n.gronden ?? []).length) throw fout("Bij deels openbaar horen gelakte passages met een grond.");
}

/** Een concept (of een nieuwe beoordeling) van één stuk opslaan. Een eerdere bevestiging vervalt. */
export async function bewaarStuk(c: Client, gemeente: string, actor: Actor, procedureId: string, objectId: string, n: WooStukInvoer): Promise<WooStuk> {
  const p = await procedureVan(c, procedureId, true);
  if (p.afgerond) throw new PlatformFout(409, "procedure-afgerond", "Deze behandeling is afgerond.");
  if (!(await magWerken(c, p, actor))) throw new PlatformFout(403, "geen-behandelaar", "Alleen de coördinator, de behandelaar, of wie in deze behandeling een taak heeft, kan stukken beoordelen.");
  toetsInvoer(n);
  if (!ID.test(objectId) || !(await stukkenIn(c, p.dossier as string)).some((s) => s.id === objectId)) {
    throw new PlatformFout(409, "niet-in-dossier", "Dit stuk staat niet in het dossier van deze behandeling.");
  }
  await toetsToegang(c, objectId, actor);
  const v = await c.query("SELECT 1 FROM versies WHERE object = $1 AND nummer = $2", [objectId, n.versie]);
  if (!v.rowCount) throw new PlatformFout(404, "versie-onbekend", `Versie ${n.versie} bestaat niet.`);
  const r = await c.query(
    `INSERT INTO woo_stukken (procedure, object, gemeente, versie, beoordeling, status, passages, keuzes, extra, gronden, toelichting, beoordeeld, beoordeeld_door)
     VALUES ($1, $2, $3, $4, $5, 'concept', $6, $7, $8, $9, $10, now(), $11)
     ON CONFLICT (procedure, object) DO UPDATE SET versie = EXCLUDED.versie, beoordeling = EXCLUDED.beoordeling, status = 'concept', passages = EXCLUDED.passages,
       keuzes = EXCLUDED.keuzes, extra = EXCLUDED.extra, gronden = EXCLUDED.gronden, toelichting = EXCLUDED.toelichting, beoordeeld = now(),
       beoordeeld_door = EXCLUDED.beoordeeld_door, bevestigd = NULL, bevestigd_door = NULL
     RETURNING *`,
    [
      procedureId,
      objectId,
      gemeente,
      n.versie,
      n.beoordeling,
      JSON.stringify(n.passages ?? []),
      JSON.stringify(n.keuzes ?? {}),
      JSON.stringify(n.extra ?? []),
      n.gronden ?? [],
      n.toelichting?.trim() || null,
      JSON.stringify(persoon(actor)),
    ],
  );
  const aantal = (n.passages ?? []).reduce((s, x) => s + x.aantal, 0);
  await logboek(c, gemeente, procedureId, actor, "beoordeling", `Concept: ${await titelVan(c, objectId)} — ${WOO_BEOORDELINGNAAM[n.beoordeling].toLowerCase()}${aantal ? `, ${aantal} gelakte passage${aantal === 1 ? "" : "s"}` : ""}.`);
  return naarStuk(r.rows[0]);
}

/** Een concept bevestigen: een ander dan wie het maakte, met recht in de behandeling (of een taak om te bevestigen). */
export async function bevestigStuk(c: Client, gemeente: string, actor: Actor, procedureId: string, objectId: string): Promise<WooStuk> {
  const p = await procedureVan(c, procedureId, true);
  if (p.afgerond) throw new PlatformFout(409, "procedure-afgerond", "Deze behandeling is afgerond.");
  // De coördinator, de behandelaar, wie startte of een beheerder; of wie de taak heeft om te bevestigen.
  if (!(await magWerken(c, p, actor, ["bevestigen"]))) {
    throw new PlatformFout(403, "geen-bevestiger", "Bevestigen doet de behandelaar of de coördinator, of wie de taak heeft om te bevestigen.");
  }
  if (!ID.test(objectId)) throw new PlatformFout(404, "stuk-onbekend", "Dit stuk is in deze behandeling niet beoordeeld.");
  const r = await c.query("SELECT * FROM woo_stukken WHERE procedure = $1 AND object = $2 FOR UPDATE", [procedureId, objectId]);
  if (!r.rowCount) throw new PlatformFout(404, "stuk-onbekend", "Dit stuk is in deze behandeling niet beoordeeld.");
  const s = r.rows[0];
  if (s.status === "bevestigd") return naarStuk(s);
  if ((s.beoordeeld_door as Persoonsverwijzing).sub === actor.sub) {
    throw new PlatformFout(409, "vier-ogen", "Wie de beoordeling maakte, bevestigt haar niet zelf: dat doet een ander (vier ogen).");
  }
  const laatste = await c.query("SELECT COALESCE(max(nummer), 0) AS n FROM versies WHERE object = $1", [objectId]);
  if (Number(laatste.rows[0].n) > s.versie) {
    throw new PlatformFout(409, "verouderd", "Het stuk heeft een nieuwere versie dan de beoordeelde. Beoordeel het opnieuw.");
  }
  if (s.beoordeling === "deels-openbaar") {
    const w = await c.query("SELECT 1 FROM weergaven WHERE object = $1 AND nummer = $2 AND soort = 'geanonimiseerd'", [objectId, s.versie]);
    if (!w.rowCount) throw new PlatformFout(409, "geen-gelakte-versie", "Er is nog geen gelakte versie van dit stuk.");
  }
  const u = await c.query("UPDATE woo_stukken SET status = 'bevestigd', bevestigd = now(), bevestigd_door = $3 WHERE procedure = $1 AND object = $2 RETURNING *", [
    procedureId,
    objectId,
    JSON.stringify(persoon(actor)),
  ]);
  await logboek(c, gemeente, procedureId, actor, "bevestigd", `Bevestigd: ${await titelVan(c, objectId)} — ${WOO_BEOORDELINGNAAM[s.beoordeling as WooStuk["beoordeling"]].toLowerCase()}.`);
  // Geen concepten meer: de taken om te bevestigen zijn klaar.
  const open = await c.query("SELECT 1 FROM woo_stukken WHERE procedure = $1 AND status = 'concept' LIMIT 1", [procedureId]);
  if (!open.rowCount) {
    const t = await c.query(
      `UPDATE taken SET status = 'afgerond', afgehandeld = now(), afgehandeld_door = $2, uitkomst = 'Alle beoordeelde stukken zijn bevestigd.'
        WHERE procedure = $1 AND soort = 'bevestigen' AND status IN ('open', 'bezig') RETURNING titel`,
      [procedureId, JSON.stringify(persoon(actor))],
    );
    if (t.rowCount) await logboek(c, gemeente, procedureId, actor, "taak", `Alle beoordelingen bevestigd; ${t.rowCount === 1 ? "de taak" : `${t.rowCount} taken`} om te bevestigen afgerond.`);
  }
  return naarStuk(u.rows[0]);
}

export async function inventaris(c: Client, procedureId: string, actor: Actor, formaat: "csv" | "html"): Promise<{ mediaType: string; data: string; bestandsnaam: string }> {
  const p = await procedureVan(c, procedureId);
  const { stukken } = await lijstStukken(c, procedureId, actor);
  const regels = maakInventaris(
    stukken.map((s) => ({ object: s.object, titel: s.titel, datum: s.datum })),
    stukken.flatMap((s) => (s.beoordeling ? [s.beoordeling] : [])),
  );
  const kenmerk = (p.kenmerk as string | null) ?? null;
  const naam = `inventarislijst${kenmerk ? `-${kenmerk.replace(/[^A-Za-z0-9-]+/g, "-")}` : ""}`;
  if (formaat === "csv") return { mediaType: "text/csv; charset=utf-8", data: inventarisCsv(regels), bestandsnaam: `${naam}.csv` };
  const vandaag = new Date().toLocaleDateString("nl-NL", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Amsterdam" });
  return {
    mediaType: "text/html; charset=utf-8",
    data: inventarisHtml(regels, { titel: `Inventarislijst Woo-verzoek${kenmerk ? ` ${kenmerk}` : ""}`, kenmerk, onderwerp: (p.onderwerp as string | null) ?? null, datum: vandaag }),
    bestandsnaam: `${naam}.html`,
  };
}

async function titelVan(c: Client, id: string): Promise<string> {
  const r = await c.query("SELECT objecttype_naam, objecttype_versie, metadata FROM objecten WHERE identificatie = $1", [id]);
  const x = r.rows[0];
  if (!x) return id.slice(0, 8);
  const t = await leesObjecttype(c, x.objecttype_naam, x.objecttype_versie).catch(() => null);
  return String((t ? rolWaarden(t.schema, x.metadata).titel : null) ?? x.metadata?.titel ?? x.metadata?.naam ?? id.slice(0, 8));
}

async function logboek(c: Client, gemeente: string, procedure: string, actor: Actor, soort: string, tekst: string) {
  await c.query("INSERT INTO procedurelog (procedure, gemeente, door, soort, tekst) VALUES ($1, $2, $3, $4, $5)", [procedure, gemeente, persoon(actor), soort, tekst.slice(0, 2000)]);
}

const GROND = { type: "string", maxLength: 12 } as const;
const INVOER = {
  type: "object",
  required: ["versie", "beoordeling"],
  additionalProperties: false,
  properties: {
    versie: { type: "integer", minimum: 1 },
    beoordeling: { enum: [...WOO_BEOORDELINGEN] },
    passages: {
      type: "array",
      maxItems: 5000,
      items: {
        type: "object",
        required: ["plaatshouder", "soort", "grond", "aantal"],
        additionalProperties: false,
        properties: { plaatshouder: { type: "string", maxLength: 60 }, soort: { type: "string", maxLength: 30 }, grond: GROND, aantal: { type: "integer", minimum: 1 } },
      },
    },
    keuzes: { type: "object", maxProperties: 5000, additionalProperties: { anyOf: [{ type: "null" }, GROND] } },
    extra: {
      type: "array",
      maxItems: 200,
      items: { type: "object", required: ["tekst", "grond"], additionalProperties: false, properties: { tekst: { type: "string", minLength: 2, maxLength: 500 }, grond: GROND } },
    },
    gronden: { type: "array", maxItems: 16, items: GROND },
    toelichting: { type: ["string", "null"], maxLength: 2000 },
  },
} as const;

export function openbaarmakingRoutes(app: FastifyInstance, context: (req: FastifyRequest) => Context): void {
  const met = <T>(req: FastifyRequest, werk: (c: Client, ctx: Context) => Promise<T>) => {
    const ctx = context(req);
    return inGemeente(ctx.gemeente, (c) => werk(c, ctx));
  };
  app.get<{ Params: { id: string } }>("/procedures/:id/stukken", (req) => met(req, (c, { actor }) => lijstStukken(c, req.params.id, actor)));
  app.put<{ Params: { id: string; object: string }; Body: WooStukInvoer }>("/procedures/:id/stukken/:object", { schema: { body: INVOER } }, (req) =>
    met(req, (c, { gemeente, actor }) => bewaarStuk(c, gemeente, actor, req.params.id, req.params.object, req.body)),
  );
  app.post<{ Params: { id: string; object: string } }>("/procedures/:id/stukken/:object/bevestigen", (req) =>
    met(req, (c, { gemeente, actor }) => bevestigStuk(c, gemeente, actor, req.params.id, req.params.object)),
  );
  app.get<{ Params: { id: string }; Querystring: { formaat?: "csv" | "html" } }>(
    "/procedures/:id/inventaris",
    { schema: { querystring: { type: "object", properties: { formaat: { enum: ["csv", "html"] } } } } },
    async (req, antwoord) => {
      const r = await met(req, (c, { actor }) => inventaris(c, req.params.id, actor, req.query.formaat ?? "html"));
      return antwoord.header("content-type", r.mediaType).header("content-disposition", `inline; filename="${r.bestandsnaam}"`).send(r.data);
    },
  );
}
