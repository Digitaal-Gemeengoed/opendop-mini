// Zoeken en verwijzingen (OA-ontwerp woo, fase 3): zoeken in het register met
// de zoektaal en filters, stukken van elders opnemen in een Woo-dossier met
// een vaste versie, toestemming van de eigenaar, en de zoekslag.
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
const IB = { sub: "zk-ib", naam: "Ingrid Informatiebeheer", beheerder: true };
const CO = { sub: "zk-co", naam: "Coby Coördinator" };
const EI = { sub: "zk-ei", naam: "Eva Eigenaar" };
const AN = { sub: "zk-an", naam: "Arie Ander" };
const kop = (actor) => ({ "x-oa-dienstsleutel": SLEUTEL, "x-oa-gemeente": G, "x-oa-actor": Buffer.from(JSON.stringify({ niveau: 1, ...actor })).toString("base64url") });
const vraag = (method, url, payload, actor = CO) => app.inject({ method, url, headers: kop(actor), payload });
const html = (s) => ({ formaat: "html", mediaType: "text/html", codering: "tekst", data: s });
const verwerk = () => verwerkRonde(beheer, maakVerwerkers(beheer, middelen, new GeenZoekindex()), 1000);
const md = (titel) => ({ titel, vertrouwelijkheidaanduiding: "intern", auteur: "Team", creatiedatum: "2026-05-01", status: "in bewerking" });
const vandaag = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam" }).format(new Date());
const stuk = async (titel, actor = CO, extra = {}) => {
  const r = await vraag("POST", "/objecten", { objecttype: "document", metadata: md(titel), inhoud: html(`<p>${titel}</p>`), ...extra }, actor);
  assert.equal(r.statusCode, 201, r.body);
  return r.json().identificatie;
};
const zoeken = async (q, actor = CO) => {
  const r = await vraag("GET", `/zoeken?${new URLSearchParams(q)}`, undefined, actor);
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};

before(async () => {
  if (overslaan) return;
  await migreer(BEHEER, { gemeenten: [{ id: G, naam: "Gemeente Noordwijk" }] });
  try { huidigePool(); } catch { maakPool(APP); }
  map = await mkdtemp(join(tmpdir(), "oa-zoekwoo-"));
  middelen = { opslag: new LokaleOpslag(join(map, "o")), sleutelbeheer: new LokaalSleutelbeheer(join(map, "s")), maxBytes: 1024 * 1024 };
  app = bouwServer({ middelen, zoekindex: new GeenZoekindex(), dienstsleutel: SLEUTEL, log: false });
  beheer = new pg.Pool({ connectionString: BEHEER });
  await verwerk();
  const m = await vraag("POST", "/objecttypen/document/model", { config: standaardConfig("rgbz") }, IB);
  assert.ok([201, 409].includes(m.statusCode), m.body);
});

after(async () => {
  if (overslaan) return;
  await app.close();
  await beheer.end();
  await huidigePool().end();
  await rm(map, { recursive: true, force: true });
});

let PLAN, MEMO, BOOM, DOSSIER_X, P, EIGEN;

test("zoeken zonder index: op naam en kenmerken in het register, met de zoektaal, filters en sorteren", { skip: overslaan }, async () => {
  PLAN = await stuk("Projectplan Houtplein-zuid");
  MEMO = await stuk("Memo parkeerdruk Houtplein-zuid");
  BOOM = await stuk("Advies bomen Houtplein-zuid", EI);
  await stuk("Concept Houtplein-zuid oud");
  const persoonlijk = await vraag("POST", "/objecten", { objecttype: "document", aard: "persoonlijk", metadata: {}, inhoud: html("<p>Mijn aantekeningen Houtplein-zuid</p>") }, CO);
  assert.equal(persoonlijk.statusCode, 201, persoonlijk.body);
  EIGEN = persoonlijk.json().identificatie;

  let a = await zoeken({ tekst: "houtplein-zuid -concept" });
  assert.equal(a.inhoudDoorzocht, false);
  assert.deepEqual(a.resultaten.map((r) => r.titel).sort(), ["Advies bomen Houtplein-zuid", "Memo parkeerdruk Houtplein-zuid", "Projectplan Houtplein-zuid"]);
  assert.equal(a.resultaten[0].gevondenIn, "kenmerken");
  assert.ok(a.facetten.some((f) => f.veld === "formaat" && f.waarden[0].waarde === "html" && f.waarden[0].aantal === 3));
  a = await zoeken({ tekst: '"memo parkeerdruk"' });
  assert.deepEqual(a.resultaten.map((r) => r.identificatie), [MEMO]);
  a = await zoeken({ tekst: "naam:bomen houtplein-zuid" });
  assert.deepEqual(a.resultaten.map((r) => r.identificatie), [BOOM]);
  a = await zoeken({ tekst: "houtplein-zuid -naam:concept", sorteren: "naam" });
  assert.deepEqual(a.resultaten.map((r) => r.titel), ["Advies bomen Houtplein-zuid", "Memo parkeerdruk Houtplein-zuid", "Projectplan Houtplein-zuid"]);
  a = await zoeken({ tekst: MEMO.slice(0, 13) });
  assert.ok(a.resultaten.some((r) => r.identificatie === MEMO), "op identificatie");
  // Persoonlijk: het eigen stuk om te bewerken, nooit voor een Woo-verzoek en nooit dat van een ander.
  assert.ok((await zoeken({ tekst: "aantekeningen" })).resultaten.length === 0, "een persoonlijk stuk heeft geen metadata om op te zoeken");
  void EIGEN;
});

test("opnemen in een Woo-dossier: een verwijzing naar een vaste versie; het stuk blijft waar het is", { skip: overslaan }, async () => {
  const D = (await vraag("POST", "/objecten", { objecttype: "dossier", metadata: { naam: "Woo Houtplein-zuid", soort: "Woo-dossier", vertrouwelijkheid: "intern", informatiecategorie: "adviezen", taak: "Omgevingsvergunningen", status: "lopend" } })).json().identificatie;
  DOSSIER_X = (await vraag("POST", "/objecten", { objecttype: "dossier", metadata: { naam: "Projectdossier Houtplein-zuid", soort: "projectdossier", vertrouwelijkheid: "intern", informatiecategorie: "adviezen", taak: "Omgevingsvergunningen", status: "lopend" } })).json().identificatie;
  assert.equal((await vraag("POST", `/objecten/${PLAN}/onderdeel-van`, { aggregatie: DOSSIER_X })).statusCode, 200);
  P = (await vraag("POST", "/procedures", { dossier: D, ontvangen: vandaag(), kenmerk: "W-ZK-1", onderwerp: "Herinrichting Houtplein-zuid" })).json().id;
  assert.equal((await vraag("POST", `/procedures/${P}/verwijzingen`, { object: PLAN }, AN)).statusCode, 403, "geen rol, geen taak");
  const v = await vraag("POST", `/procedures/${P}/verwijzingen`, { object: PLAN });
  assert.equal(v.statusCode, 201, v.body);
  assert.equal(v.json().status, "opgenomen");
  assert.equal(v.json().versie, 1);
  assert.equal((await vraag("POST", `/procedures/${P}/verwijzingen`, { object: DOSSIER_X })).statusCode, 409, "geen dossier zelf");
  assert.equal((await vraag("GET", `/objecten/${PLAN}`)).json().onderdeelVan[0].identificatie, DOSSIER_X, "blijft in zijn eigen dossier");
  // Een nieuwe versie: de vastgezette blijft de beoordeelde.
  assert.equal((await vraag("POST", `/objecten/${PLAN}/versies`, { inhoud: html("<p>Projectplan, versie 2</p>") })).statusCode, 201);
  const s = (await vraag("GET", `/procedures/${P}/stukken`)).json();
  const regel = s.stukken.find((x) => x.object === PLAN);
  assert.equal(regel.via, "verwijzing");
  assert.equal(regel.versie, 1);
  assert.equal(regel.nieuwereVersie, 2);
  assert.equal((await vraag("PUT", `/procedures/${P}/stukken/${PLAN}`, { versie: 1, beoordeling: "openbaar" })).statusCode, 200);
  // Bij het zoeken voor deze behandeling: opgenomen en vastgezet.
  const a = await zoeken({ tekst: "houtplein-zuid", doel: "woo", procedure: P });
  const r = a.resultaten.find((x) => x.identificatie === PLAN);
  assert.deepEqual(r.woo, { status: "opgenomen", versie: 1 });
  assert.ok(r.bescherming.includes("woo"));
  assert.equal(r.in.titel, "Projectdossier Houtplein-zuid");
  assert.ok((await zoeken({ tekst: "houtplein-zuid", bescherming: "woo" })).resultaten.some((x) => x.identificatie === PLAN));
});

test("niet vernietigen of onleesbaar maken zolang het verzoek loopt", { skip: overslaan }, async () => {
  const r = await vraag("POST", `/objecten/${PLAN}/onleesbaar`, { reden: "Proef: mag niet tijdens een Woo-verzoek" }, IB);
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(r.json().fout, "woo-verzoek");
});

test("toestemming van de eigenaar: een taak; alleen de eigenaar beslist; bij bezwaar neemt de behandelaar toch op", { skip: overslaan }, async () => {
  assert.equal((await vraag("PUT", "/gemeente/instellingen", { wooToestemmingEigenaar: true }, IB)).statusCode, 200);
  const v = (await vraag("POST", `/procedures/${P}/verwijzingen`, { object: BOOM })).json();
  assert.equal(v.status, "wacht-op-eigenaar");
  assert.equal(v.eigenaar.sub, EI.sub);
  const taak = (await vraag("GET", "/taken", undefined, EI)).json().taken.find((t) => t.id === v.taak);
  assert.equal(taak.soort, "toestemming");
  assert.ok(!(await vraag("GET", `/procedures/${P}/stukken`)).json().stukken.some((x) => x.object === BOOM), "nog niet opgenomen");
  assert.equal((await vraag("POST", `/taken/${v.taak}`, { status: "afgerond" }, CO)).json().fout, "alleen-eigenaar");
  assert.equal((await vraag("POST", `/taken/${v.taak}`, { status: "geweigerd", uitkomst: "Concept, nog niet afgestemd" }, EI)).statusCode, 200);
  let w = (await vraag("GET", `/procedures/${P}/stukken`)).json().verwijzingen.find((x) => x.object === BOOM);
  assert.equal(w.status, "bezwaar");
  assert.equal(w.uitkomst, "Concept, nog niet afgestemd");
  assert.equal((await vraag("POST", `/procedures/${P}/verwijzingen/${BOOM}/opnemen`, { reden: "Valt onder het verzoek" }, AN)).statusCode, 403);
  assert.equal((await vraag("POST", `/procedures/${P}/verwijzingen/${BOOM}/opnemen`, { reden: "Valt onder het verzoek; de Woo vraagt alle informatie" })).statusCode, 200);
  assert.ok((await vraag("GET", `/procedures/${P}/stukken`)).json().stukken.some((x) => x.object === BOOM));
  // Eigen stuk: geen toestemming nodig. Akkoord van de eigenaar: opgenomen.
  assert.equal((await vraag("POST", `/procedures/${P}/verwijzingen`, { object: MEMO })).json().status, "opgenomen");
  const ander = await stuk("Raadsvoorstel Houtplein-zuid", EI);
  const v2 = (await vraag("POST", `/procedures/${P}/verwijzingen`, { object: ander })).json();
  assert.equal((await vraag("POST", `/taken/${v2.taak}`, { status: "afgerond" }, EI)).statusCode, 200);
  w = (await vraag("GET", `/procedures/${P}/stukken`)).json().verwijzingen.find((x) => x.object === ander);
  assert.equal(w.status, "opgenomen");
  assert.equal((await vraag("PUT", "/gemeente/instellingen", { wooToestemmingEigenaar: false }, IB)).statusCode, 200);
});

test("uit het dossier halen: de verwijzing en de beoordeling weg, het stuk blijft", { skip: overslaan }, async () => {
  assert.equal((await vraag("POST", `/procedures/${P}/verwijzingen/${PLAN}/intrekken`)).statusCode, 200);
  const s = (await vraag("GET", `/procedures/${P}/stukken`)).json();
  assert.ok(!s.stukken.some((x) => x.object === PLAN));
  assert.equal((await vraag("GET", `/objecten/${PLAN}`)).statusCode, 200);
  assert.equal((await vraag("POST", `/procedures/${P}/verwijzingen/${PLAN}/intrekken`)).statusCode, 404);
});

test("zoekslag vastleggen; in het logboek en in de inventarislijst", { skip: overslaan }, async () => {
  const z = await vraag("POST", `/procedures/${P}/zoekslagen`, { vraag: "houtplein-zuid -concept", filters: { soort: "html" }, bronnen: ["register", "schijven"], aantal: 3, toegevoegd: 2 });
  assert.equal(z.statusCode, 201, z.body);
  assert.equal((await vraag("POST", `/procedures/${P}/zoekslagen`, { vraag: "x", bronnen: ["register"], aantal: 1 }, AN)).statusCode, 403);
  const l = (await vraag("GET", `/procedures/${P}/zoekslagen`, undefined, AN)).json().zoekslagen;
  assert.equal(l.length, 1);
  assert.equal(l[0].vraag, "houtplein-zuid -concept");
  assert.ok((await vraag("GET", `/procedures/${P}`)).json().logboek.some((x) => x.soort === "zoekslag"));
  const inv = await vraag("GET", `/procedures/${P}/inventaris`);
  assert.ok(inv.body.includes("<h2>Zoekslagen</h2>"));
});

test("is de zoekindex even weg, dan zoekt het register (en zegt dat de inhoud niet doorzocht is)", { skip: overslaan }, async () => {
  const kapot = { soort: "opensearch", async zoek() { throw new Error("connect ECONNREFUSED zoekindex:9200"); }, async indexeer() {}, async verwijder() {}, async kenmerk() { return "x"; } };
  const a = bouwServer({ middelen, zoekindex: kapot, dienstsleutel: SLEUTEL, log: false });
  const r = await a.inject({ method: "GET", url: "/zoeken?tekst=houtplein-zuid", headers: kop(CO) });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().inhoudDoorzocht, false);
  assert.ok(r.json().resultaten.length > 0);
  await a.close();
});
