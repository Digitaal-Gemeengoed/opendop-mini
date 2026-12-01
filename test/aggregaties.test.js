// Aggregaties (OA-ontwerp aggregaties): map, dossier en zaak als object zonder
// inhoud; een stuk erin via een expliciete relatie; erven van classificatie,
// bewaartermijn, legal hold en minimale vertrouwelijkheid; afwijken met een
// reden; vernietigen van een hele aggregatie via een lijst.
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
const G = "katwijk";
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
const md = (titel, vertrouwelijk = "intern") => ({ titel, vertrouwelijkheidaanduiding: vertrouwelijk, auteur: "Team", creatiedatum: "2026-01-10", status: "in bewerking" });
const dossier = (naam, extra = {}) => ({ objecttype: "dossier", metadata: { naam, vertrouwelijkheid: "intern", informatiecategorie: "adviezen", taak: "Omgevingsvergunningen", status: "lopend", ...extra } });

before(async () => {
  if (overslaan) return;
  await migreer(BEHEER, { gemeenten: [{ id: G, naam: "Gemeente Katwijk" }] });
  try { huidigePool(); } catch { maakPool(APP); }
  map = await mkdtemp(join(tmpdir(), "oa-agg-"));
  middelen = { opslag: new LokaleOpslag(join(map, "o")), sleutelbeheer: new LokaalSleutelbeheer(join(map, "s")), maxBytes: 1024 * 1024 };
  app = bouwServer({ middelen, zoekindex: new GeenZoekindex(), dienstsleutel: SLEUTEL, log: false });
  beheer = new pg.Pool({ connectionString: BEHEER });
  await verwerk();
  assert.equal((await vraag("POST", "/objecttypen/document/model", { config: standaardConfig("rgbz") }, IB1)).statusCode, 201);
  assert.equal((await vraag("POST", "/classificatiemodel", { config: MODEL }, IB1)).statusCode, 201);
});

after(async () => {
  if (overslaan) return;
  await app.close();
  await beheer.end();
  await huidigePool().end();
  await rm(map, { recursive: true, force: true });
});

const stuk = async (titel, vertrouwelijk) => {
  const r = await vraag("POST", "/objecten", { objecttype: "document", metadata: md(titel, vertrouwelijk), inhoud: html(`<p>${titel}</p>`) });
  assert.equal(r.statusCode, 201, r.body);
  return r.json().identificatie;
};

test("een aggregatie: zakelijk, zonder inhoud, met standaardtypen map, dossier en zaak", { skip: overslaan }, async () => {
  const typen = (await vraag("GET", "/objecttypen")).json().map((t) => t.naam);
  for (const n of ["map", "dossier", "zaak"]) assert.ok(typen.includes(n), n);
  const d = await vraag("POST", "/objecten", dossier("Bouw Duinweg 1"));
  assert.equal(d.statusCode, 201, d.body);
  assert.equal(d.json().aggregatie, "dossier");
  assert.equal(d.json().aantalOnderdelen, 0);
  const id = d.json().identificatie;
  assert.equal((await vraag("POST", `/objecten/${id}/versies`, { inhoud: html("<p>x</p>") })).json().fout, "aggregatie-geen-inhoud");
  assert.equal((await vraag("POST", "/objecten", { ...dossier("x"), inhoud: html("<p>x</p>") })).json().fout, "aggregatie-geen-inhoud");
  assert.equal((await vraag("POST", "/objecten", { objecttype: "dossier", aard: "persoonlijk" })).json().fout, "aggregatie-zakelijk");
  const z = await vraag("POST", "/objecten", { objecttype: "zaak", metadata: { naam: "Aanvraag vergunning", zaaknummer: "Z-2026-001", vertrouwelijkheid: "intern" } });
  assert.equal(z.statusCode, 201, z.body);
  assert.equal(z.json().aggregatie, "zaak");
});

test("een stuk in een dossier: relatie met gebeurtenis, vertrouwelijkheid ten minste die van het dossier, voorstellen", { skip: overslaan }, async () => {
  const d = (await vraag("POST", "/objecten", dossier("Bezwaar Jansen", { vertrouwelijkheid: "vertrouwelijk" }))).json().identificatie;
  const s = await stuk("Bezwaarschrift", "intern");
  const r = await vraag("POST", `/objecten/${s}/onderdeel-van`, { aggregatie: d });
  assert.equal(r.statusCode, 200, r.body);
  const o = r.json();
  assert.equal(o.onderdeelVan[0].identificatie, d);
  assert.equal(o.onderdeelVan[0].titel, "Bezwaar Jansen");
  assert.equal(o.metadata.vertrouwelijkheidaanduiding, "vertrouwelijk", "verhoogd tot die van het dossier");
  assert.equal(o.geerfd.vertrouwelijkheid.minimum, "vertrouwelijk");
  assert.equal(o.geerfd.voorstel?.informatiecategorie, "adviezen", "voorstel uit het dossier");
  const ev = (await vraag("GET", `/objecten/${s}/gebeurtenissen`)).json().map((e) => e.type);
  assert.ok(ev.includes("relatie.onderdeel-van"));

  // Lager zetten mag niet.
  const lager = await vraag("PUT", `/objecten/${s}/metadata`, { metadata: { ...o.metadata, vertrouwelijkheidaanduiding: "intern" } });
  assert.equal(lager.statusCode, 422, lager.body);
  assert.equal(lager.json().fout, "metadata-ongeldig");

  // Het dossier strenger: het stuk volgt.
  const dm = (await vraag("GET", `/objecten/${d}`)).json().metadata;
  assert.equal((await vraag("PUT", `/objecten/${d}/metadata`, { metadata: { ...dm, vertrouwelijkheid: "vertrouwelijk" } })).statusCode, 200);

  const lijst = (await vraag("GET", `/objecten/${d}/onderdelen`)).json();
  assert.deepEqual(lijst.map((x) => x.identificatie), [s]);
  assert.equal(lijst[0].titel, "Bezwaarschrift");
  assert.equal((await vraag("GET", `/objecten/${d}`)).json().aantalOnderdelen, 1);

  // Geen kringen; geen persoonlijk stuk; alleen in een aggregatie.
  const sub = (await vraag("POST", "/objecten", dossier("Deeldossier"))).json().identificatie;
  assert.equal((await vraag("POST", `/objecten/${sub}/onderdeel-van`, { aggregatie: d })).statusCode, 200);
  assert.equal((await vraag("POST", `/objecten/${d}/onderdeel-van`, { aggregatie: sub })).json().fout, "aggregatie-kring");
  assert.equal((await vraag("POST", `/objecten/${s}/onderdeel-van`, { aggregatie: s })).json().fout, "geen-aggregatie");
  const p = (await vraag("POST", "/objecten", { objecttype: "document", aard: "persoonlijk", inhoud: html("<p>p</p>") })).json().identificatie;
  assert.equal((await vraag("POST", `/objecten/${p}/onderdeel-van`, { aggregatie: d })).json().fout, "persoonlijk-geen-aggregatie");

  // Losmaken.
  const los = (await vraag("POST", `/objecten/${s}/onderdeel-van`, { aggregatie: null })).json();
  assert.equal(los.onderdeelVan, undefined);
  assert.equal(los.geerfd, undefined);
});

test("classificatie en bewaartermijn erven; afwijken alleen met reden; legal hold van het dossier", { skip: overslaan }, async () => {
  const d = (await vraag("POST", "/objecten", dossier("Vergunning Zeeweg 5"))).json().identificatie;
  const s = await stuk("Besluit vergunning");
  await vraag("POST", `/objecten/${s}/onderdeel-van`, { aggregatie: d });
  // Afsluiten vraagt eerst een classificatie.
  const dm = (await vraag("GET", `/objecten/${d}`)).json().metadata;
  assert.equal((await vraag("PUT", `/objecten/${d}/metadata`, { metadata: { ...dm, status: "afgesloten" } })).json().fout, "status-vraagt-classificatie");
  assert.equal((await vraag("PUT", `/objecten/${d}/classificatie`, { resultaat: "1.4" })).statusCode, 200);

  let o = (await vraag("GET", `/objecten/${s}`)).json();
  assert.equal(o.classificatie.resultaat, "1.4");
  assert.equal(o.geerfd.classificatie.identificatie, d);
  assert.ok(o.bewaren && !o.bewaren.archiefactiedatum, "termijn nog niet ingegaan: het dossier is lopend");

  // Afsluiten: de bewaartermijn van het stuk gaat in.
  assert.equal((await vraag("PUT", `/objecten/${d}/metadata`, { metadata: { ...dm, status: "afgesloten" } })).statusCode, 200);
  await beheer.query(`UPDATE objecten SET statusdata = '{"afgesloten": "2015-01-01"}'::jsonb WHERE identificatie = $1`, [d]);
  o = (await vraag("GET", `/objecten/${s}`)).json();
  assert.equal(o.bewaren.brondatum, "2015-01-01");
  assert.equal(o.bewaren.archiefactiedatum, "2020-01-01");

  // Afwijken zonder reden kan niet; met reden wel; en weer volgen.
  assert.equal((await vraag("PUT", `/objecten/${s}/classificatie`, { resultaat: "1.1.1" })).json().fout, "classificatie-geerfd");
  const af = await vraag("PUT", `/objecten/${s}/classificatie`, { resultaat: "1.1.1", afwijkingReden: "Dit besluit is van blijvend belang" });
  assert.equal(af.statusCode, 200, af.body);
  assert.equal(af.json().classificatie.resultaat, "1.1.1");
  assert.ok(af.json().afwijking.reden.startsWith("Dit besluit"));
  assert.equal(af.json().geerfd.classificatie, undefined);
  const volg = (await vraag("POST", `/objecten/${s}/classificatie/volgen`, {})).json();
  assert.equal(volg.afwijking, null);
  assert.equal(volg.classificatie.resultaat, "1.4");

  // Legal hold op het dossier geldt voor het stuk.
  assert.equal((await vraag("POST", `/objecten/${d}/legal-hold`, { aan: true, reden: "Rechtszaak over Zeeweg 5" }, IB1)).statusCode, 200);
  o = (await vraag("GET", `/objecten/${s}`)).json();
  assert.equal(o.legalHold.van.identificatie, d);
  assert.equal((await vraag("POST", `/objecten/${s}/onleesbaar`, { reden: "Proef: onder legal hold" }, IB1)).json().fout, "legal-hold");
  assert.equal((await vraag("POST", `/objecten/${d}/legal-hold`, { aan: false, reden: "Rechtszaak afgerond" }, IB1)).statusCode, 200);

  // Vernietigen: het dossier staat op de lijst, het stuk gaat mee.
  const k = (await vraag("GET", "/vernietiging/kandidaten", undefined, IB1)).json().kandidaten;
  assert.ok(k.some((x) => x.object === d && x.titel.includes("1 onderdeel")), JSON.stringify(k));
  assert.ok(!k.some((x) => x.object === s), "het stuk niet los");
  const l = (await vraag("POST", "/vernietigingslijsten", { soort: "vernietiging", objecten: [d] }, IB1)).json();
  await vraag("POST", `/vernietigingslijsten/${l.id}/beoordeling`, { besluit: "goedkeuren" }, IB2);
  const u = (await vraag("POST", `/vernietigingslijsten/${l.id}/uitvoeren`, {}, IB2)).json();
  assert.equal(u.regels[0].uitkomst, "vernietigd", JSON.stringify(u.regels));
  assert.equal((await vraag("GET", `/objecten/${s}`)).json().vernietigd.lijst, l.id);
  assert.equal((await vraag("GET", `/objecten/${d}`)).json().vernietigd.soort, "vernietiging");
  await verwerk();
});

test("een stuk dat afwijkt en nog niet aan de beurt is, houdt het dossier tegen", { skip: overslaan }, async () => {
  const d = (await vraag("POST", "/objecten", dossier("Oud dossier"))).json().identificatie;
  const s = await stuk("Blijvend stuk");
  await vraag("POST", `/objecten/${s}/onderdeel-van`, { aggregatie: d });
  await vraag("PUT", `/objecten/${d}/classificatie`, { resultaat: "1.4" });
  const dm = (await vraag("GET", `/objecten/${d}`)).json().metadata;
  await vraag("PUT", `/objecten/${d}/metadata`, { metadata: { ...dm, status: "afgesloten" } });
  await beheer.query(`UPDATE objecten SET statusdata = '{"afgesloten": "2015-01-01"}'::jsonb WHERE identificatie = $1`, [d]);
  await vraag("PUT", `/objecten/${s}/classificatie`, { resultaat: "1.1.1", afwijkingReden: "Van blijvend belang voor de gemeente" });
  const k = (await vraag("GET", "/vernietiging/kandidaten", undefined, IB1)).json().kandidaten;
  assert.ok(!k.some((x) => x.object === d), "niet op de lijst zolang een stuk erin blijvend bewaard wordt");
});

test("dossier versie 2 met soort; de laatste wijziging met wie", { skip: overslaan }, async () => {
  const t = (await vraag("GET", "/objecttypen/dossier")).json();
  assert.equal(t.versie, 2);
  assert.ok(t.schema.properties.soort.enum.includes("projectdossier"));
  const d = await vraag("POST", "/objecten", { objecttype: "dossier", metadata: { naam: "Nieuwbouw school", soort: "projectdossier", vertrouwelijkheid: "intern" } });
  assert.equal(d.statusCode, 201, d.body);
  assert.equal(d.json().objecttype.versie, 2);
  assert.equal(d.json().laatsteWijziging.door, "Mieke");
  // Versie 1 blijft bruikbaar.
  assert.equal((await vraag("GET", "/objecttypen/dossier?versie=1")).json().versie, 1);
});
