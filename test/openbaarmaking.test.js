// Openbaarmaking (OA-ontwerp woo, fase 2): de stukken van een Woo-dossier,
// een beoordeling per stuk met gelakte passages en hun weigeringsgrond, vier
// ogen bij bevestigen, en de inventarislijst.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { migreer } from "../dist/migreer.js";
import { maakPool, huidigePool } from "../dist/db.js";
import { LokaleOpslag } from "../dist/opslag.js";
import { LokaalSleutelbeheer } from "../dist/sleutelbeheer.js";
import { bouwServer } from "../dist/server.js";
import { verwerkRonde, maakVerwerkers } from "../dist/worker.js";
import { GeenZoekindex } from "../dist/zoekindex.js";
import { standaardConfig } from "@digitaalgemeengoed/oa-contract";

const BEHEER = process.env.TEST_DATABASE_URL_BEHEER;
const APP = process.env.TEST_DATABASE_URL;
const overslaan = !BEHEER || !APP;
const SLEUTEL = "test-dienstsleutel-0123456789";
const G = "noordwijk";
let app, map, beheer, middelen;

const MW = { sub: "m-1", naam: "Mieke" };
const IB1 = { sub: "ib-1", naam: "Ingrid", beheerder: true };
const IB2 = { sub: "ib-2", naam: "Ivo", beheerder: true };
const kop = (actor = MW) => ({
  "x-oa-dienstsleutel": SLEUTEL,
  "x-oa-gemeente": G,
  "x-oa-actor": Buffer.from(JSON.stringify({ niveau: 1, ...actor })).toString("base64url"),
});
const vraag = (method, url, payload, actor) => app.inject({ method, url, headers: kop(actor), payload });
const html = (s) => ({ formaat: "html", mediaType: "text/html", codering: "tekst", data: s });
const verwerk = () => verwerkRonde(beheer, maakVerwerkers(beheer, middelen, new GeenZoekindex()), 1000);

const MODEL = { naam: "Katwijk 2026", selectielijst: "gemeenten-2020", attributen: [], vergrendelBij: ["definitief"], termijnStartBij: "definitief" };
const md = (titel, datum = "2026-01-10") => ({ titel, vertrouwelijkheidaanduiding: "intern", auteur: "Team", creatiedatum: datum, status: "in bewerking" });
const dossier = (naam) => ({ objecttype: "dossier", metadata: { naam, soort: "Woo-dossier", vertrouwelijkheid: "intern", informatiecategorie: "adviezen", taak: "Omgevingsvergunningen", status: "lopend" } });
const CO = { sub: "ob-co", naam: "Coby Coördinator" };
const BH = { sub: "ob-bh", naam: "Bas Behandelaar" };
const AN = { sub: "ob-an", naam: "Anouk Afdeling" };
const DERDE = { sub: "ob-dr", naam: "Daan Derde" };
const vandaag = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam" }).format(new Date());

before(async () => {
  if (overslaan) return;
  await migreer(BEHEER, { gemeenten: [{ id: G, naam: "Gemeente Noordwijk" }] });
  try { huidigePool(); } catch { maakPool(APP); }
  map = await mkdtemp(join(tmpdir(), "oa-openb-"));
  middelen = { opslag: new LokaleOpslag(join(map, "o")), sleutelbeheer: new LokaalSleutelbeheer(join(map, "s")), maxBytes: 1024 * 1024 };
  app = bouwServer({ middelen, zoekindex: new GeenZoekindex(), dienstsleutel: SLEUTEL, log: false });
  beheer = new pg.Pool({ connectionString: BEHEER });
  await verwerk();
  assert.equal((await vraag("POST", "/objecttypen/document/model", { config: standaardConfig("rgbz") }, IB1)).statusCode, 201);
});

after(async () => {
  if (overslaan) return;
  await app.close();
  await beheer.end();
  await huidigePool().end();
  await rm(map, { recursive: true, force: true });
});

let P, D, BRIEF, MEMO, MAP, NOTITIE;

test("de stukken van het dossier, ook in een map erin; met de ontbrekende metadata", { skip: overslaan }, async () => {
  D = (await vraag("POST", "/objecten", dossier("Woo-verzoek wijkfonds"), CO)).json().identificatie;
  const r = await vraag("POST", "/procedures", { dossier: D, ontvangen: vandaag(), kenmerk: "W-2026-042", behandelaar: BH }, CO);
  assert.equal(r.statusCode, 201, r.body);
  P = r.json().id;
  const stuk = async (titel, datum, inhoud, actor = CO) => {
    const x = await vraag("POST", "/objecten", { objecttype: "document", metadata: md(titel, datum), inhoud: html(inhoud) }, actor);
    assert.equal(x.statusCode, 201, x.body);
    return x.json().identificatie;
  };
  BRIEF = await stuk("Brief aan aanvrager", "2026-02-01", "<p>Beste Jan Jansen, uw BSN is 111222333.</p>");
  MEMO = await stuk("Memo", "2026-01-15", "<p>Intern advies.</p>");
  MAP = (await vraag("POST", "/objecten", { objecttype: "map", metadata: { naam: "Bijlagen", vertrouwelijkheid: "intern" } }, CO)).json().identificatie;
  NOTITIE = await stuk("Notitie", "2026-03-01", "<p>Notitie.</p>");
  for (const [o, a] of [[BRIEF, D], [MEMO, D], [MAP, D], [NOTITIE, MAP]]) assert.equal((await vraag("POST", `/objecten/${o}/onderdeel-van`, { aggregatie: a }, CO)).statusCode, 200);
  const l = await vraag("GET", `/procedures/${P}/stukken`, undefined, AN);
  assert.equal(l.statusCode, 200, l.body);
  const stukken = l.json().stukken;
  assert.deepEqual(stukken.map((s) => s.titel).sort(), ["Brief aan aanvrager", "Memo", "Notitie"], "geen mappen, wel wat erin zit");
  assert.equal(stukken.find((s) => s.object === BRIEF).versie, 1);
  assert.ok(Array.isArray(stukken[0].ontbreekt));
});

test("concept opslaan: wie in de behandeling werkt; geldige gronden; een stuk buiten het dossier niet", { skip: overslaan }, async () => {
  const concept = { versie: 1, beoordeling: "deels-openbaar", passages: [{ plaatshouder: "PERSOON 1", soort: "naam", grond: "5.1.2.e", aantal: 1 }, { plaatshouder: "BSN 1", soort: "bsn", grond: "5.1.1.e", aantal: 1 }], keuzes: {}, extra: [] };
  assert.equal((await vraag("PUT", `/procedures/${P}/stukken/${BRIEF}`, concept, DERDE)).statusCode, 403, "geen rol en geen taak");
  assert.equal((await vraag("PUT", `/procedures/${P}/stukken/${BRIEF}`, { ...concept, passages: [{ ...concept.passages[0], grond: "9.9.9" }] }, CO)).statusCode, 400);
  assert.equal((await vraag("PUT", `/procedures/${P}/stukken/${MEMO}`, { versie: 1, beoordeling: "niet-openbaar" }, CO)).statusCode, 400, "niet openbaar zonder grond");
  const los = (await vraag("POST", "/objecten", { objecttype: "document", metadata: md("Los"), inhoud: html("<p>x</p>") }, CO)).json().identificatie;
  assert.equal((await vraag("PUT", `/procedures/${P}/stukken/${los}`, { versie: 1, beoordeling: "openbaar" }, CO)).statusCode, 409);
  // Anouk krijgt de taak om te anonimiseren: dan mag zij het concept maken.
  assert.equal((await vraag("POST", "/taken", { procedure: P, soort: "anonimiseren", aan: { soort: "medewerker", id: AN.sub, naam: AN.naam } }, CO)).statusCode, 201);
  const r = await vraag("PUT", `/procedures/${P}/stukken/${BRIEF}`, { ...concept, keuzes: { "PERSOON 2": null, "PERSOON 3": "5.1.2.h" } }, AN);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().status, "concept");
  assert.equal(r.json().beoordeeldDoor.sub, AN.sub);
  assert.deepEqual(r.json().keuzes, { "PERSOON 2": null, "PERSOON 3": "5.1.2.h" }, "niet lakken blijft null");
  assert.equal((await vraag("PUT", `/procedures/${P}/stukken/${MEMO}`, { versie: 1, beoordeling: "niet-openbaar", gronden: ["5.2.1"], toelichting: "Intern beraad" }, AN)).statusCode, 200);
});

test("bevestigen: niet door wie beoordeelde (vier ogen); deels openbaar vraagt een gelakte versie; de bevestigtaak sluit", { skip: overslaan }, async () => {
  assert.equal((await vraag("POST", `/procedures/${P}/stukken/${BRIEF}/bevestigen`, {}, AN)).statusCode, 403, "Anouk heeft geen taak om te bevestigen");
  assert.equal((await vraag("POST", "/taken", { procedure: P, soort: "bevestigen", aan: { soort: "medewerker", id: BH.sub, naam: BH.naam } }, CO)).statusCode, 201);
  // Coby maakt zelf een concept van de notitie: zij mag het niet bevestigen.
  assert.equal((await vraag("PUT", `/procedures/${P}/stukken/${NOTITIE}`, { versie: 1, beoordeling: "openbaar" }, CO)).statusCode, 200);
  const vo = await vraag("POST", `/procedures/${P}/stukken/${NOTITIE}/bevestigen`, {}, CO);
  assert.equal(vo.statusCode, 409);
  assert.equal(vo.json().fout, "vier-ogen");
  assert.equal((await vraag("POST", `/procedures/${P}/stukken/${BRIEF}/bevestigen`, {}, BH)).json().fout, "geen-gelakte-versie");
  const anon = await vraag("POST", `/objecten/${BRIEF}/versies/1/anonimisering`, { inhoud: html("<p>Beste [PERSOON 1 · 5.1.2.e], uw BSN is [BSN 1 · 5.1.1.e].</p>"), overzicht: { naam: 1, bsn: 1 } }, AN);
  assert.equal(anon.statusCode, 201, anon.body);
  for (const o of [BRIEF, MEMO, NOTITIE]) {
    const b = await vraag("POST", `/procedures/${P}/stukken/${o}/bevestigen`, {}, BH);
    assert.equal(b.statusCode, 200, b.body);
    assert.equal(b.json().bevestigdDoor.sub, BH.sub);
  }
  const d = (await vraag("GET", `/procedures/${P}`, undefined, CO)).json();
  assert.equal(d.taken.find((t) => t.soort === "bevestigen").status, "afgerond");
  assert.ok(d.logboek.some((l) => l.tekst.startsWith("Bevestigd: Brief aan aanvrager")));
});

test("een nieuwere versie: de beoordeling is verouderd; opnieuw beoordelen maakt weer een concept", { skip: overslaan }, async () => {
  assert.equal((await vraag("POST", `/objecten/${NOTITIE}/versies`, { inhoud: html("<p>Notitie, aangevuld.</p>") }, CO)).statusCode, 201);
  const s = (await vraag("GET", `/procedures/${P}/stukken`, undefined, CO)).json().stukken.find((x) => x.object === NOTITIE);
  assert.equal(s.versie, 2);
  assert.equal(s.beoordeling.verouderd, true);
  assert.equal((await vraag("PUT", `/procedures/${P}/stukken/${NOTITIE}`, { versie: 2, beoordeling: "openbaar" }, AN)).json().status, "concept");
});

test("inventarislijst: csv en html, op datum, met gronden", { skip: overslaan }, async () => {
  const csv = await vraag("GET", `/procedures/${P}/inventaris?formaat=csv`, undefined, DERDE);
  assert.equal(csv.statusCode, 200, csv.body);
  assert.match(csv.headers["content-type"], /text\/csv/);
  const regels = csv.body.replace(/^\uFEFF/, "").trim().split("\r\n");
  assert.equal(regels.length, 4);
  assert.match(regels[1], /^1;Memo;2026-01-15;Niet openbaar;5\.2\.1;Intern beraad;/);
  assert.match(regels[2], /^2;Brief aan aanvrager;2026-02-01;Deels openbaar;5\.1\.1\.e, 5\.1\.2\.e;/);
  const h = await vraag("GET", `/procedures/${P}/inventaris`, undefined, DERDE);
  assert.match(h.headers["content-type"], /text\/html/);
  assert.ok(h.body.includes("Inventarislijst Woo-verzoek W-2026-042"));
});

test("een andere gemeente ziet de stukken niet", { skip: overslaan }, async () => {
  const r = await app.inject({ method: "GET", url: `/procedures/${P}/stukken`, headers: { ...kop(CO), "x-oa-gemeente": "katwijk" } });
  assert.equal(r.statusCode, 404);
});
