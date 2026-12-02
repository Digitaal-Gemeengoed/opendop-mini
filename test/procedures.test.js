// Procedures, taken en werkgroepen (OA-ontwerp woo, fase 1): een Woo-verzoek
// bij een dossier, de termijn, wie wat mag, taken voor een medewerker of een
// werkgroep, en het logboek.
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
const md = (titel, vertrouwelijk = "intern") => ({ titel, vertrouwelijkheidaanduiding: vertrouwelijk, auteur: "Team", creatiedatum: "2026-01-10", status: "in bewerking" });
const dossier = (naam, extra = {}) => ({ objecttype: "dossier", metadata: { naam, vertrouwelijkheid: "intern", informatiecategorie: "adviezen", taak: "Omgevingsvergunningen", status: "lopend", ...extra } });

before(async () => {
  if (overslaan) return;
  await migreer(BEHEER, { gemeenten: [{ id: G, naam: "Gemeente Noordwijk" }] });
  try { huidigePool(); } catch { maakPool(APP); }
  map = await mkdtemp(join(tmpdir(), "oa-proc-"));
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

const CO = { sub: "co-1", naam: "Coby Coördinator" };
const AN = { sub: "an-1", naam: "Anouk Afdeling" };
const DERDE = { sub: "dr-1", naam: "Daan Derde" };
const vandaag = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam" }).format(new Date());
const dagenTerug = (n) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam" }).format(new Date(Date.now() - n * 86400000));

async function maakDossier(naam) {
  const r = await vraag("POST", "/objecten", dossier(naam, { soort: "Woo-dossier" }), CO);
  assert.equal(r.statusCode, 201, r.body);
  return r.json().identificatie;
}

test("Woo-verzoek starten bij een dossier, met de termijn", { skip: overslaan }, async () => {
  const doc = await vraag("POST", "/objecten", { objecttype: "document", metadata: md("Memo"), inhoud: html("<p>x</p>") }, CO);
  assert.equal((await vraag("POST", "/procedures", { dossier: doc.json().identificatie, ontvangen: vandaag() }, CO)).statusCode, 409, "alleen bij een dossier");
  const d = await maakDossier("Woo-verzoek parkeerdruk Houtplein");
  const r = await vraag("POST", "/procedures", { dossier: d, ontvangen: dagenTerug(3), kenmerk: "W-2026-011", onderwerp: "Parkeerdruk Houtplein" }, CO);
  assert.equal(r.statusCode, 201, r.body);
  const p = r.json();
  assert.equal(p.stap, "ontvangen");
  assert.equal(p.dossierTitel, "Woo-verzoek parkeerdruk Houtplein");
  assert.equal(p.coordinator.sub, "co-1");
  assert.ok(["op-tijd", "let-op"].includes(p.termijn.stand));
  assert.equal(p.termijn.kanVerdagen, true);
  assert.equal(p.logboek.length, 1);
  assert.equal((await vraag("POST", "/procedures", { dossier: d, ontvangen: vandaag() }, CO)).statusCode, 409, "één lopende per dossier");
  assert.equal((await vraag("POST", "/procedures", { dossier: d, ontvangen: "2999-01-01" }, CO)).statusCode, 400);
  // Een stuk in het dossier vindt de procedure van het dossier.
  assert.equal((await vraag("POST", `/objecten/${doc.json().identificatie}/onderdeel-van`, { aggregatie: d }, CO)).statusCode, 200);
  const via = (await vraag("GET", `/objecten/${doc.json().identificatie}/procedure`, null, AN)).json();
  assert.equal(via.procedure.id, p.id);
  assert.equal((await vraag("GET", `/objecten/${d}/procedure`, null, AN)).json().procedure.kenmerk, "W-2026-011");
  const lijst = (await vraag("GET", "/procedures", null, IB1)).json().procedures;
  assert.ok(lijst.some((x) => x.id === p.id));
});

test("Wie de procedure mag wijzigen; verdagen, opschorten, besluit, afronden", { skip: overslaan }, async () => {
  const d = await maakDossier("Woo bomenkap");
  const p = (await vraag("POST", "/procedures", { dossier: d, ontvangen: dagenTerug(5) }, CO)).json();
  assert.equal((await vraag("POST", `/procedures/${p.id}/stap`, { stap: "vergaren" }, AN)).statusCode, 403, "een andere medewerker niet");
  assert.equal((await vraag("POST", `/procedures/${p.id}/stap`, { stap: "bestaat-niet" }, CO)).statusCode, 400);
  assert.equal((await vraag("POST", `/procedures/${p.id}/stap`, { stap: "vergaren" }, CO)).json().stap, "vergaren");
  assert.equal((await vraag("POST", `/procedures/${p.id}/wijzigen`, { behandelaar: AN }, CO)).json().behandelaar.naam, "Anouk Afdeling");
  // Nu mag de behandelaar het ook.
  assert.equal((await vraag("POST", `/procedures/${p.id}/verdagen`, { reden: "" }, AN)).statusCode, 400);
  const v = (await vraag("POST", `/procedures/${p.id}/verdagen`, { reden: "Omvang: 400 documenten" }, AN)).json();
  assert.equal(v.verdaagd, true);
  assert.equal((await vraag("POST", `/procedures/${p.id}/verdagen`, { reden: "nog eens" }, AN)).statusCode, 409);
  const o = (await vraag("POST", `/procedures/${p.id}/opschorten`, { van: dagenTerug(1), reden: "Zienswijze bewonersvereniging" }, CO)).json();
  assert.equal(o.termijn.stand, "opgeschort");
  assert.equal((await vraag("POST", `/procedures/${p.id}/opschorten`, { van: vandaag() }, CO)).statusCode, 409);
  const h = (await vraag("POST", `/procedures/${p.id}/hervatten`, { tot: vandaag() }, CO)).json();
  assert.equal(h.termijn.opgeschorteDagen, 2);
  assert.equal(h.opschortingen[0].tot, vandaag());
  const b = (await vraag("POST", `/procedures/${p.id}/besluit`, { datum: vandaag() }, CO)).json();
  assert.equal(b.termijn.stand, "besloten");
  assert.equal(b.stap, "besluit");
  // Een beheerder (portaal) mag afronden; open taken vervallen.
  await vraag("POST", "/taken", { procedure: p.id, soort: "overig", aan: { soort: "medewerker", id: AN.sub } }, CO);
  const af = (await vraag("POST", `/procedures/${p.id}/afronden`, null, IB1)).json();
  assert.ok(af.afgerond);
  assert.equal(af.taken[0].status, "vervallen");
  assert.deepEqual(af.logboek.map((l) => l.soort).slice(0, 2), ["afgerond", "taak"]);
  assert.equal((await vraag("POST", `/procedures/${p.id}/stap`, { stap: "vergaren" }, CO)).statusCode, 409);
  assert.ok(!(await vraag("GET", "/procedures", null, IB1)).json().procedures.some((x) => x.id === p.id), "afgerond: niet in de open lijst");
  assert.ok((await vraag("GET", "/procedures?status=alle", null, IB1)).json().procedures.some((x) => x.id === p.id));
  // Een nieuwe behandeling bij hetzelfde dossier kan weer.
  assert.equal((await vraag("POST", "/procedures", { dossier: d, ontvangen: vandaag() }, CO)).statusCode, 201);
});

test("Taken voor een medewerker en een werkgroep, ook op een bestand", { skip: overslaan }, async () => {
  const d = await maakDossier("Woo Kleverlaan 12");
  const p = (await vraag("POST", "/procedures", { dossier: d, ontvangen: dagenTerug(2) }, CO)).json();
  // Werkgroepen: alleen een beheerder (het portaal).
  assert.equal((await vraag("POST", "/werkgroepen", { naam: "Vergunningen", leden: [AN] }, CO)).statusCode, 403);
  const w = (await vraag("POST", "/werkgroepen", { naam: "Vergunningen", omschrijving: "Afdeling", leden: [AN, AN] }, IB1)).json();
  assert.equal(w.leden.length, 1, "dubbel lid één keer");
  const t1 = await vraag("POST", "/taken", { procedure: p.id, soort: "vergaren", toelichting: "Alle mails over parkeren", aan: { soort: "werkgroep", id: w.id }, deadline: vandaag() }, CO);
  assert.equal(t1.statusCode, 201, t1.body);
  assert.equal(t1.json().titel, "Informatie vergaren");
  assert.equal(t1.json().aan.naam, "Vergunningen");
  assert.equal((await vraag("GET", `/procedures/${p.id}`, undefined, CO)).json().stap, "vergaren", "de eerste vergaartaak zet het verzoek door");
  const doc = (await vraag("POST", "/objecten", { objecttype: "document", metadata: md("Notitie"), inhoud: html("<p>y</p>") }, AN)).json();
  // AN gebruikte de assistent al: CO kan haar op naam een taak geven.
  const t2 = (await vraag("POST", "/taken", { object: doc.identificatie, soort: "toestemming", aan: { soort: "medewerker", id: AN.sub } }, CO)).json();
  assert.equal(t2.aan.naam, "Anouk Afdeling");
  assert.equal(t2.objectTitel, "Notitie");
  assert.ok((await vraag("GET", "/medewerkers", null, CO)).json().medewerkers.some((m) => m.sub === "an-1"));
  assert.equal((await vraag("POST", "/taken", { soort: "overig", aan: { soort: "medewerker", id: "x" } }, CO)).statusCode, 400);
  assert.equal((await vraag("POST", "/taken", { procedure: p.id, soort: "overig", aan: { soort: "werkgroep", id: "00000000-0000-4000-8000-000000000000" } }, CO)).statusCode, 404);

  const mijn = (await vraag("GET", "/taken", null, AN)).json().taken;
  assert.deepEqual(mijn.map((t) => t.soort).sort(), ["toestemming", "vergaren"]);
  assert.ok(mijn.find((t) => t.soort === "vergaren").procedureUiterlijk);
  assert.equal((await vraag("GET", "/taken", null, DERDE)).json().taken.length, 0);
  assert.equal((await vraag("GET", `/taken?object=${doc.identificatie}`, null, DERDE)).json().taken.length, 1);

  assert.equal((await vraag("POST", `/taken/${t1.json().id}`, { status: "bezig" }, DERDE)).statusCode, 403);
  assert.equal((await vraag("POST", `/taken/${t1.json().id}`, { status: "bezig" }, AN)).json().status, "bezig", "als lid van de werkgroep");
  assert.equal((await vraag("POST", `/taken/${t2.id}`, { status: "geweigerd" }, AN)).statusCode, 400, "weigeren met reden");
  const g = (await vraag("POST", `/taken/${t2.id}`, { status: "geweigerd", uitkomst: "Concept, niet opnemen" }, AN)).json();
  assert.equal(g.afgehandeldDoor.sub, "an-1");
  assert.equal((await vraag("POST", `/taken/${t2.id}`, { status: "afgerond" }, AN)).statusCode, 409);
  const k = (await vraag("POST", `/taken/${t1.json().id}`, { status: "afgerond", uitkomst: "12 documenten in het dossier" }, AN)).json();
  assert.equal(k.status, "afgerond");
  const detail = (await vraag("GET", `/procedures/${p.id}`, null, DERDE)).json();
  assert.equal(detail.takenKlaar, 1);
  assert.equal(detail.takenOpen, 0);
  assert.ok(detail.logboek.some((l) => /12 documenten/.test(l.tekst)));
  // Werkgroep laten vervallen: geen taken meer via die groep.
  await vraag("PUT", `/werkgroepen/${w.id}`, { naam: "Vergunningen", leden: [AN], vervallen: true }, IB1);
  assert.equal((await vraag("GET", "/werkgroepen", null, CO)).json().werkgroepen.length, 0);
  assert.equal((await vraag("GET", "/werkgroepen?alle=1", null, IB1)).json().werkgroepen.length, 1);
});

test("Een andere gemeente ziet niets", { skip: overslaan }, async () => {
  const r = await app.inject({ method: "GET", url: "/procedures?status=alle", headers: { ...kop(IB1), "x-oa-gemeente": "katwijk" } });
  assert.ok(r.statusCode === 200 ? r.json().procedures.length === 0 : r.statusCode >= 400);
});
