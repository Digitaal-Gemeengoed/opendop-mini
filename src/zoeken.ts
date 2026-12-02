/**
 * Zoeken (OA-ADR-007; OA-ontwerp woo, fase 3). De index is nooit de bron van
 * waarheid: elk resultaat komt uit het register, met Row Level Security.
 *
 * - De zoekindex (OpenSearch) doorzoekt de inhoud; het register zoekt op naam,
 *   kenmerken (metadata) en identificatie. Zo vind je ook een stuk dat
 *   versleuteld is (de inhoud staat niet in de index) of als de index uit staat.
 * - De zoektaal: woorden, "een zin", -uitsluiten, naam:, door:, soort:, dossier:.
 * - Filters met aantallen (facetten), sorteren, en bij een Woo-verzoek of een
 *   stuk al is opgenomen. Persoonlijke stukken van anderen ziet niemand; bij
 *   een Woo-verzoek ook de eigen niet (die vallen buiten de zoekslag).
 */
import type { PoolClient as Client } from "pg";
import {
  BESCHERMINGNAAM,
  indexTekst,
  parseerZoekvraag,
  pastBij,
  rolWaarden,
  vandaagInNederland,
  type Actor,
  type AggregatieVerwijzing,
  type Bescherming,
  type Facet,
  type Zoekantwoord,
  type Zoekresultaat,
  type Zoekvraag,
} from "@digitaalgemeengoed/oa-contract";
import { inGemeente } from "./db.js";
import { leesObject } from "./objecten.js";
import { GeenZoekindex, ZoekenUit, type Treffer, type Zoekindex } from "./zoekindex.js";

const MAX_KANDIDATEN = 500;

interface Kandidaat {
  r: Zoekresultaat & { aard: string };
  tekst: string;
  index?: Treffer;
  registerScore: number;
}

export async function zoek(zoekindex: Zoekindex, gemeente: string, actor: Actor, vraag: Zoekvraag): Promise<Zoekantwoord> {
  const delen = parseerZoekvraag(vraag.tekst);
  const aantal = Math.min(Math.max(vraag.aantal ?? 20, 1), 100);

  // 1. De zoekindex: de inhoud.
  let treffers: Treffer[] = [];
  let inhoudDoorzocht = !(zoekindex instanceof GeenZoekindex);
  if (inhoudDoorzocht && delen.woorden.length) {
    try {
      treffers = await zoekindex.zoek(gemeente, { ...vraag, tekst: indexTekst(delen), aantal: 50 });
    } catch (e) {
      // De index start nog, of is even weg: dan zoekt het register op naam en kenmerken (en zegt dat).
      inhoudDoorzocht = false;
      if (!(e instanceof ZoekenUit)) console.error(`zoekindex ${gemeente}: ${(e as Error).message}; gezocht in het register`);
    }
  }
  const perIndex = new Map(treffers.map((t) => [t.identificatie, t]));

  return inGemeente(gemeente, async (c) => {
    // 2. Het register: wat de index vond, en wat op naam, kenmerken of identificatie past.
    const woorden = delen.woorden.map((w) => `%${w.replace(/[%_\\]/g, (x) => `\\${x}`)}%`);
    const tekstVoorwaarde = woorden.length ? woorden.map((_, i) => `(o.metadata::text ILIKE $${i + 4} OR o.identificatie::text ILIKE $${i + 4})`).join(" AND ") : "TRUE";
    const r = await c.query(
      `SELECT o.identificatie, o.objecttype_naam, o.objecttype_versie, o.metadata, o.aard, o.aggregatie, o.versleuteld, o.legal_hold,
              o.classificatie->>'resultaat' AS klasse, o.aangemaakt_door, o.onderdeel_van,
              v.nummer AS versie, v.formaat, v.vastgelegd, v.door AS versie_door,
              mg.naam AS door_naam, a.metadata AS in_metadata, a.aggregatie AS in_niveau, a.objecttype_naam AS in_type, a.objecttype_versie AS in_typeversie
         FROM objecten o
         LEFT JOIN LATERAL (SELECT nummer, formaat, vastgelegd, door FROM versies WHERE object = o.identificatie ORDER BY nummer DESC LIMIT 1) v ON TRUE
         LEFT JOIN medewerkers_gezien mg ON mg.gemeente = o.gemeente AND mg.sub = COALESCE(v.door, o.aangemaakt_door)
         LEFT JOIN objecten a ON a.identificatie = o.onderdeel_van
        WHERE o.vernietigd IS NULL AND o.onleesbaar_gemaakt IS NULL
          AND (o.aard = 'zakelijk' OR ($2 AND o.aard = 'persoonlijk' AND o.aangemaakt_door = $3))
          AND (o.identificatie = ANY($1::uuid[]) OR (${tekstVoorwaarde}))
        ORDER BY o.aangemaakt DESC
        LIMIT ${MAX_KANDIDATEN}`,
      [[...perIndex.keys()], vraag.doel !== "woo", actor.sub, ...woorden],
    );

    const schemas = new Map<string, unknown>();
    const schema = async (naam: string, versie: number) => {
      const k = `${naam}@${versie}`;
      if (!schemas.has(k)) schemas.set(k, (await c.query("SELECT schema FROM objecttypen WHERE naam = $1 AND versie = $2", [naam, versie])).rows[0]?.schema);
      return schemas.get(k);
    };

    // Wat al in een lopend Woo-verzoek zit: vastgezet (en bij deze behandeling: opgenomen of in het dossier).
    const woo = await wooStand(c, vraag.procedure);

    const kandidaten: Kandidaat[] = [];
    for (const x of r.rows) {
      const md = (x.metadata ?? {}) as Record<string, unknown>;
      const kern = rolWaarden(await schema(x.objecttype_naam, x.objecttype_versie), md);
      const titel = String(kern.titel ?? md.titel ?? md.naam ?? x.identificatie);
      let inAgg: AggregatieVerwijzing | null = null;
      if (x.onderdeel_van) {
        const ik = x.in_type ? rolWaarden(await schema(x.in_type, x.in_typeversie), x.in_metadata ?? {}) : {};
        inAgg = { identificatie: x.onderdeel_van, niveau: x.in_niveau, titel: String(ik.titel ?? x.in_metadata?.naam ?? "") || null };
      }
      const bescherming: Bescherming[] = [];
      if (x.legal_hold) bescherming.push("legal-hold");
      if (woo.vastgezet.has(x.identificatie)) bescherming.push("woo");
      if (x.versleuteld) bescherming.push("versleuteld");
      const it = perIndex.get(x.identificatie);
      const tekst = `${titel} ${JSON.stringify(md)} ${x.identificatie}`;
      kandidaten.push({
        r: {
          identificatie: x.identificatie,
          objecttype: { naam: x.objecttype_naam, versie: x.objecttype_versie },
          metadata: md,
          kern,
          versie: x.versie ?? null,
          fragmenten: it?.fragmenten ?? [],
          score: it?.score ?? 0,
          titel,
          formaat: x.formaat ?? null,
          aggregatie: x.aggregatie ?? null,
          gewijzigd: x.vastgelegd ? new Date(x.vastgelegd).toISOString() : null,
          gewijzigdDoor: x.door_naam ?? null,
          in: inAgg,
          classificatie: x.klasse ?? null,
          bescherming,
          gevondenIn: it ? "inhoud" : "kenmerken",
          woo: woo.bij.get(x.identificatie) ?? null,
          aard: x.aard,
        },
        tekst,
        index: it,
        registerScore: titel.toLowerCase().includes(delen.woorden[0] ?? "\u0000") ? 2 : 1,
      });
    }

    // 3. Zoektaal en filters.
    const veldWaarde = (k: Kandidaat, veld: string) =>
      veld === "naam" ? (k.r.titel ?? "") : veld === "door" ? (k.r.gewijzigdDoor ?? "") : veld === "soort" ? (k.r.formaat ?? (k.r.aggregatie ? k.r.aggregatie : "")) : (k.r.in?.titel ?? "");
    let gevonden = kandidaten.filter((k) => {
      if (!k.index && !pastBij(delen, k.tekst)) return false;
      if (k.index && delen.uitsluiten.some((w) => k.tekst.toLowerCase().includes(w))) return false;
      for (const v of delen.velden) {
        const past = veldWaarde(k, v.veld).toLowerCase().includes(v.waarde);
        if (past === v.niet) return false;
      }
      return true;
    });
    // Onder bewaartermijn vraagt de bewaartermijn van het stuk: alleen uitrekenen als het nodig is.
    const bewaartermijn = async (k: Kandidaat) => {
      if (k.r.bescherming!.includes("bewaartermijn") || k.r.aggregatie) return;
      const o = await leesObject(c, k.r.identificatie).catch(() => null);
      if (o?.bewaren?.archiefactiedatum && o.bewaren.archiefactiedatum > vandaagInNederland()) k.r.bescherming!.push("bewaartermijn");
    };
    if (vraag.bescherming === "bewaartermijn") for (const k of gevonden) await bewaartermijn(k);
    gevonden = gevonden.filter(
      (k) =>
        (!vraag.informatiecategorie || k.r.kern?.informatiecategorie === vraag.informatiecategorie) &&
        (!vraag.vertrouwelijkheid || k.r.kern?.vertrouwelijkheid === vraag.vertrouwelijkheid) &&
        (!vraag.objecttype || k.r.objecttype.naam === vraag.objecttype) &&
        (!vraag.formaat || (k.r.formaat ?? k.r.aggregatie) === vraag.formaat) &&
        (!vraag.classificatie || k.r.classificatie === vraag.classificatie) &&
        (!vraag.bescherming || k.r.bescherming!.includes(vraag.bescherming)),
    );

    // 4. Sorteren.
    const sorteer = vraag.sorteren ?? "relevantie";
    gevonden.sort((a, b) =>
      sorteer === "naam"
        ? (a.r.titel ?? "").localeCompare(b.r.titel ?? "", "nl")
        : sorteer === "gewijzigd"
          ? (b.r.gewijzigd ?? "").localeCompare(a.r.gewijzigd ?? "")
          : (b.index ? 10 + b.index.score : b.registerScore) - (a.index ? 10 + a.index.score : a.registerScore) || (b.r.gewijzigd ?? "").localeCompare(a.r.gewijzigd ?? ""),
    );

    const facetten = maakFacetten(gevonden.map((k) => k.r));
    const pagina = gevonden.slice(0, aantal);
    if (vraag.bescherming !== "bewaartermijn") for (const k of pagina) await bewaartermijn(k);
    const resultaten = pagina.map((k) => {
      const { aard: _, ...rest } = k.r;
      return rest;
    });
    return { resultaten, nietBevestigd: treffers.filter((t) => !kandidaten.some((k) => k.r.identificatie === t.identificatie)).length, facetten, inhoudDoorzocht };
  });
}

function maakFacetten(lijst: Zoekresultaat[]): Facet[] {
  const tel = (veld: Facet["veld"], naam: string, waarden: (r: Zoekresultaat) => (string | null | undefined)[]): Facet => {
    const m = new Map<string, number>();
    for (const r of lijst) for (const w of new Set(waarden(r).filter((x): x is string => !!x))) m.set(w, (m.get(w) ?? 0) + 1);
    return { veld, naam, waarden: [...m].map(([waarde, aantal]) => ({ waarde, aantal })).sort((a, b) => b.aantal - a.aantal || a.waarde.localeCompare(b.waarde, "nl")) };
  };
  return [
    tel("formaat", "Soort", (r) => [r.formaat ?? r.aggregatie]),
    tel("door", "Gewijzigd door", (r) => [r.gewijzigdDoor]),
    tel("classificatie", "Classificatie", (r) => [r.classificatie]),
    tel("bescherming", "Bescherming", (r) => r.bescherming ?? []),
    tel("vertrouwelijkheid", "Vertrouwelijkheid", (r) => [r.kern?.vertrouwelijkheid]),
    tel("informatiecategorie", "Woo-informatiecategorie", (r) => [r.kern?.informatiecategorie]),
  ].filter((f) => f.waarden.length);
}

export const beschermingNaam = (b: Bescherming) => BESCHERMINGNAAM[b];

/**
 * Wat in een lopend Woo-verzoek zit (vastgezet), en voor één behandeling per
 * stuk de stand: opgenomen via een verwijzing (met status), of in het dossier.
 */
export async function wooStand(c: Client, procedure?: string): Promise<{ vastgezet: Set<string>; bij: Map<string, { status: "opgenomen" | "wacht-op-eigenaar" | "bezwaar" | "in-dossier"; versie?: number }> }> {
  const vastgezet = new Set<string>(
    (
      await c.query(
        `SELECT w.object FROM woo_verwijzingen w JOIN procedures p ON p.id = w.procedure WHERE p.afgerond IS NULL AND w.status = 'opgenomen'
         UNION
         SELECT o.identificatie FROM procedures p,
           LATERAL (WITH RECURSIVE boom AS (SELECT p.dossier AS id UNION ALL SELECT x.identificatie FROM objecten x JOIN boom b ON x.onderdeel_van = b.id) SELECT id AS identificatie FROM boom) o
          WHERE p.afgerond IS NULL`,
      )
    ).rows.map((x) => x.object ?? x.identificatie),
  );
  const bij = new Map<string, { status: "opgenomen" | "wacht-op-eigenaar" | "bezwaar" | "in-dossier"; versie?: number }>();
  if (procedure && /^[0-9a-f-]{36}$/i.test(procedure)) {
    const p = await c.query("SELECT dossier FROM procedures WHERE id = $1", [procedure]);
    if (p.rowCount) {
      const boom = await c.query(
        "WITH RECURSIVE boom AS (SELECT $1::uuid AS id UNION ALL SELECT x.identificatie FROM objecten x JOIN boom b ON x.onderdeel_van = b.id) SELECT id FROM boom",
        [p.rows[0].dossier],
      );
      for (const x of boom.rows) bij.set(x.id, { status: "in-dossier" });
      for (const x of (await c.query("SELECT object, status, versie FROM woo_verwijzingen WHERE procedure = $1", [procedure])).rows) bij.set(x.object, { status: x.status, versie: x.versie });
    }
  }
  return { vastgezet, bij };
}
