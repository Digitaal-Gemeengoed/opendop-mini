// Vernietigen (OA-ontwerp vernietigen): een persoonlijk stuk door de maker
// (alles, of één versie), het logboek versleuteld en afgeschermd, legal hold,
// instellingen per gemeente, en vernietigingslijsten voor zakelijke stukken
// (vernietiging na de bewaartermijn en overbrenging), met vier ogen.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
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

const MAKER = { sub: "m-1", naam: "Mieke" };
const ANDER = { sub: "m-2", naam: "Mo" };
const IB1 = { sub: "ib-1", naam: "Ingrid", beheerder: true };
const IB2 = { sub: "ib-2", naam: "Ivo", beheerder: true };
const kop = (actor = MAKER) => ({
  "x-oa-dienstsleutel": SLEUTEL,
  "x-oa-gemeente": G,
  "x-oa-actor": Buffer.from(JSON.stringify({ niveau: 1, ...actor })).toString("base64url"),
});
const vraag = (method, url, payload, actor) => app.inject({ method, url, headers: kop(actor), payload });
const html = (s) => ({ formaat: "html", mediaType: "text/html", codering: "tekst", data: s });
const verwerk = () => verwerkRonde(beheer, maakVerwerkers(beheer, middelen, new GeenZoekindex()), 1000);
const bestanden = async (sub) => (await readdir(join(map, "o", sub), { recursive: true }).catch(() => [])).filter((x) => x.includes("/"));

const MODEL = {
  naam: "Noordwijk 2026",
  selectielijst: "gemeenten-2020",
  attributen: [],
  vergrendelBij: ["definitief"],
  termijnStartBij: "definitief",
};
const md = (titel, status) => ({ titel, vertrouwelijkheidaanduiding: "intern", auteur: "Team", creatiedatum: "2026-01-10", informatiecategorie: "adviezen", status });

before(async () => {
  if (overslaan) return;
  await migreer(BEHEER, { gemeenten: [{ id: G, naam: "Gemeente Noordwijk" }] });
  try { huidigePool(); } catch { maakPool(APP); }
  map = await mkdtemp(join(tmpdir(), "oa-vern-"));
  middelen = { opslag: new LokaleOpslag(join(map, "o")), sleutelbeheer: new LokaalSleutelbeheer(join(map, "s")), maxBytes: 1024 * 1024 };
  app = bouwServer({ middelen, zoekindex: new GeenZoekindex(), dienstsleutel: SLEUTEL, log: false });
  beheer = new pg.Pool({ connectionString: BEHEER });
  await verwerk();
  // Het metadatamodel met status (rgbz), zodat stukken een status krijgen en de bewaartermijn kan ingaan.
  const r = await vraag("POST", "/objecttypen/document/model", { config: standaardConfig("rgbz") }, { sub: "ib-1", naam: "Ingrid", beheerder: true });
  assert.equal(r.statusCode, 201, r.body);
});

after(async () => {
  if (overslaan) return;
  await app.close();
  await beheer.end();
  await huidigePool().end();
  await rm(map, { recursive: true, force: true });
});

test("persoonlijk: één versie vernietigen, dan het hele stuk; alleen de identificatie blijft", { skip: overslaan }, async () => {
  const o = await vraag("POST", "/objecten", { objecttype: "document", aard: "persoonlijk", inhoud: html("<p>Mijn aantekening, eerste versie.</p>") });
  assert.equal(o.statusCode, 201, o.body);
  const id = o.json().identificatie;
  assert.equal((await vraag("POST", `/objecten/${id}/versies`, { inhoud: html("<p>Tweede versie.</p>") })).statusCode, 201);
  assert.equal((await bestanden(`${G}-persoonlijk`)).length >= 2, true);

  // Een ander ziet het stuk niet en kan het dus ook niet vernietigen.
  assert.equal((await vraag("POST", `/objecten/${id}/vernietigen`, {}, ANDER)).statusCode, 404);

  const v = await vraag("POST", `/objecten/${id}/versies/1/vernietigen`, {});
  assert.equal(v.statusCode, 200, v.body);
  assert.ok(v.json().versies[0].vernietigd);
  assert.equal(v.json().versies[0].sha256, "");
  assert.equal((await vraag("GET", `/objecten/${id}/versies/1/inhoud`)).statusCode, 410);
  assert.equal((await vraag("GET", `/objecten/${id}/versies/2/inhoud`)).statusCode, 200, "de andere versie blijft leesbaar");
  assert.equal((await vraag("POST", `/objecten/${id}/versies/2/vernietigen`, {})).json().fout, "laatste-versie");
  await verwerk();
  assert.equal((await bestanden(`${G}-persoonlijk`)).filter((b) => b.includes(id) && b.includes("/1-")).length, 0, "versie 1 is uit de opslag");

  const d = await vraag("POST", `/objecten/${id}/vernietigen`, {});
  assert.equal(d.statusCode, 200, d.body);
  const x = d.json();
  assert.equal(x.vernietigd.soort, "persoonlijk");
  assert.deepEqual(x.versies, []);
  assert.deepEqual(x.metadata, {});
  assert.ok(x.onleesbaarGemaakt);
  await verwerk();
  assert.equal((await bestanden(`${G}-persoonlijk`)).filter((b) => b.includes(id)).length, 0, "niets meer in de opslag");

  // Het logboek: plaats en type blijven, de gegevens en de actor zijn afgeschermd.
  const ev = await beheer.query("SELECT type, gegevens, actor FROM gebeurtenissen WHERE object_id = $1 ORDER BY volgnummer", [id]);
  const voor = ev.rows.filter((e) => e.type !== "object.vernietigd");
  assert.ok(voor.length >= 3);
  assert.ok(voor.every((e) => e.gegevens.afgeschermd === true && e.actor.afgeschermd === true));
  // Nog eens vernietigen of een versie toevoegen kan niet.
  assert.equal((await vraag("POST", `/objecten/${id}/vernietigen`, {})).json().fout, "vernietigd");
  assert.equal((await vraag("POST", `/objecten/${id}/versies`, { inhoud: html("<p>nieuw</p>") })).json().fout, "vernietigd");
});

test("het logboek: metadata versleuteld met de objectsleutel; alleen afschermen is toegestaan", { skip: overslaan }, async () => {
  const o = await vraag("POST", "/objecten", { objecttype: "document", metadata: md("Brief aan mevrouw Jansen", "in bewerking"), inhoud: html("<p>Brief</p>") });
  assert.equal(o.statusCode, 201, o.body);
  const id = o.json().identificatie;
  const r = await beheer.query("SELECT id, gegevens FROM gebeurtenissen WHERE object_id = $1 AND type = 'object.aangemaakt'", [id]);
  const g = r.rows[0].gegevens;
  assert.equal(g.metadata, undefined, "geen leesbare metadata in het logboek");
  assert.equal(typeof g.versleuteld, "string");
  assert.ok(!JSON.stringify(g).includes("Jansen"));
  const api = (await vraag("GET", `/objecten/${id}/gebeurtenissen`)).json();
  assert.equal(api.find((e) => e.type === "object.aangemaakt").gegevens.metadata.titel, "Brief aan mevrouw Jansen", "via het platform ontsleuteld");

  // De database weigert elke andere wijziging, ook als beheerder.
  await assert.rejects(beheer.query("UPDATE gebeurtenissen SET type = 'x' WHERE id = $1", [r.rows[0].id]), /alleen toegevoegd/);
  await assert.rejects(beheer.query("UPDATE gebeurtenissen SET gegevens = '{}' WHERE id = $1", [r.rows[0].id]), /alleen toegevoegd/);
  await assert.rejects(beheer.query("DELETE FROM gebeurtenissen WHERE id = $1", [r.rows[0].id]), /alleen toegevoegd/);
});

test("zakelijk vernietig je niet zelf; legal hold; instellingen per gemeente", { skip: overslaan }, async () => {
  const z = (await vraag("POST", "/objecten", { objecttype: "document", metadata: md("Notitie", "in bewerking"), inhoud: html("<p>Zakelijk</p>") })).json();
  assert.equal((await vraag("POST", `/objecten/${z.identificatie}/vernietigen`, {})).json().fout, "zakelijk-via-lijst");
  assert.equal((await vraag("POST", `/objecten/${z.identificatie}/versies`, { inhoud: html("<p>2</p>") })).statusCode, 201);
  assert.equal((await vraag("POST", `/objecten/${z.identificatie}/versies/1/vernietigen`, {})).json().fout, "zakelijk-versie");

  const p = (await vraag("POST", "/objecten", { objecttype: "document", aard: "persoonlijk", inhoud: html("<p>Privé</p>") })).json();
  assert.equal((await vraag("POST", `/objecten/${p.identificatie}/legal-hold`, { aan: true, reden: "Rechtszaak 2026/123 tegen de gemeente" })).statusCode, 403, "alleen informatiebeheer");
  // Informatiebeheer ziet een persoonlijk stuk niet: legal hold op een zakelijk stuk.
  const lh = await vraag("POST", `/objecten/${z.identificatie}/legal-hold`, { aan: true, reden: "Rechtszaak 2026/123 tegen de gemeente" }, IB1);
  assert.equal(lh.statusCode, 200, lh.body);
  assert.ok(lh.json().legalHold.sinds);
  assert.equal((await vraag("POST", `/objecten/${z.identificatie}/onleesbaar`, { reden: "Proef: mag niet onder legal hold" }, IB1)).json().fout, "legal-hold");
  assert.equal((await vraag("POST", `/objecten/${z.identificatie}/legal-hold`, { aan: false, reden: "Rechtszaak 2026/123 afgerond" }, IB1)).json().legalHold, null);

  // Instellingen: alleen informatiebeheer zet ze; uit = de maker mag niet vernietigen.
  assert.equal((await vraag("PUT", "/gemeente/instellingen", { persoonlijkVernietigen: false })).statusCode, 403);
  const i = await vraag("PUT", "/gemeente/instellingen", { persoonlijkVernietigen: false }, IB1);
  assert.equal(i.json().persoonlijkVernietigen, false);
  assert.equal((await vraag("GET", "/gemeente/instellingen")).json().vierOgen, true);
  assert.equal((await vraag("POST", `/objecten/${p.identificatie}/vernietigen`, {})).json().fout, "uitgezet");
  await vraag("PUT", "/gemeente/instellingen", { persoonlijkVernietigen: true }, IB1);
  assert.equal((await vraag("POST", `/objecten/${p.identificatie}/vernietigen`, {})).statusCode, 200);
});

test("vernietigingslijst: kandidaten, vier ogen, uitvoeren, verklaring; overbrenging", { skip: overslaan }, async () => {
  const pm = await vraag("POST", "/classificatiemodel", { config: MODEL }, IB1);
  assert.equal(pm.statusCode, 201, pm.body);

  // Vernietigen: resultaat 1.4 (5 jaar na definitief); de status kreeg het in 2015.
  const maak = async (titel, resultaat) => {
    const o = (await vraag("POST", "/objecten", { objecttype: "document", metadata: md(titel, "in bewerking"), inhoud: html(`<p>${titel}</p>`) })).json();
    assert.equal((await vraag("PUT", `/objecten/${o.identificatie}/classificatie`, { resultaat })).statusCode, 200);
    assert.equal((await vraag("PUT", `/objecten/${o.identificatie}/metadata`, { metadata: md(titel, "definitief") })).statusCode, 200);
    return o.identificatie;
  };
  const oud = await maak("Oud verslag over de heer De Boer", "1.4");
  const nieuw = await maak("Verslag van dit jaar", "1.4");
  const blijvend = await maak("Raadsbesluit", "1.1.1");
  await beheer.query(`UPDATE objecten SET statusdata = '{"definitief": "2015-01-01"}'::jsonb WHERE identificatie = $1`, [oud]);
  // Met een legal hold mag het (nog) niet op een lijst.
  const legal = await maak("Oud dossier in een rechtszaak", "1.4");
  await beheer.query(`UPDATE objecten SET statusdata = '{"definitief": "2015-01-01"}'::jsonb WHERE identificatie = $1`, [legal]);
  await vraag("POST", `/objecten/${legal}/legal-hold`, { aan: true, reden: "Rechtszaak loopt nog steeds" }, IB1);

  // Niet voor een medewerker.
  assert.equal((await vraag("GET", "/vernietiging/kandidaten")).statusCode, 403);
  const k = (await vraag("GET", "/vernietiging/kandidaten", undefined, IB1)).json().kandidaten;
  assert.deepEqual(k.map((x) => x.object), [oud], "alleen het stuk met een verstreken bewaartermijn");
  assert.equal(k[0].titel, "Oud verslag over de heer De Boer");
  // Onleesbaar maken (sleutel vernietigen) kan niet zolang de bewaartermijn loopt.
  assert.equal((await vraag("POST", `/objecten/${nieuw}/onleesbaar`, { reden: "Proef: bewaartermijn loopt nog" }, IB1)).json().fout, "bewaartermijn-loopt");
  assert.equal((await vraag("POST", `/objecten/${blijvend}/onleesbaar`, { reden: "Proef: blijvend bewaren" }, IB1)).json().fout, "blijvend-bewaren");

  assert.equal((await vraag("POST", "/vernietigingslijsten", { soort: "vernietiging", objecten: [nieuw] }, IB1)).json().fout, "geen-kandidaat");
  const l = await vraag("POST", "/vernietigingslijsten", { soort: "vernietiging", objecten: [oud], toelichting: "Ronde 2026" }, IB1);
  assert.equal(l.statusCode, 201, l.body);
  const lijst = l.json();
  assert.equal(lijst.status, "concept");
  assert.equal((await vraag("GET", "/vernietiging/kandidaten", undefined, IB1)).json().kandidaten.length, 0, "staat al op een lijst");
  assert.equal((await vraag("POST", `/vernietigingslijsten/${lijst.id}/uitvoeren`, {}, IB1)).json().fout, "lijst-niet-goedgekeurd");
  assert.equal((await vraag("POST", `/vernietigingslijsten/${lijst.id}/beoordeling`, { besluit: "goedkeuren" }, IB1)).json().fout, "vier-ogen");
  assert.equal((await vraag("POST", `/vernietigingslijsten/${lijst.id}/beoordeling`, { besluit: "goedkeuren", toelichting: "Akkoord" }, IB2)).json().status, "goedgekeurd");
  const u = await vraag("POST", `/vernietigingslijsten/${lijst.id}/uitvoeren`, {}, IB2);
  assert.equal(u.statusCode, 200, u.body);
  const verklaring = u.json();
  assert.equal(verklaring.status, "uitgevoerd");
  assert.equal(verklaring.regels[0].uitkomst, "vernietigd");
  assert.equal(verklaring.regels[0].titel, null, "geen titel in de verklaring");
  assert.equal(verklaring.regels[0].resultaat, "1.4");

  const weg = (await vraag("GET", `/objecten/${oud}`)).json();
  assert.equal(weg.vernietigd.soort, "vernietiging");
  assert.equal(weg.vernietigd.lijst, lijst.id);
  assert.deepEqual(weg.versies, []);
  // Zakelijk: wie het deed blijft in het logboek, de gegevens niet.
  const ev = await beheer.query("SELECT type, gegevens, actor FROM gebeurtenissen WHERE object_id = $1 AND type = 'metadata.vastgelegd'", [oud]);
  assert.ok(ev.rows.every((e) => e.gegevens.afgeschermd && e.actor.sub === "m-1"));
  assert.ok(!JSON.stringify(ev.rows).includes("De Boer"));

  // Overbrenging: blijvend bewaren, pas na bevestiging van de archiefdienst.
  const ok = (await vraag("GET", "/vernietiging/kandidaten?soort=overbrenging", undefined, IB1)).json().kandidaten;
  assert.deepEqual(ok.map((x) => x.object), [blijvend]);
  const ob = (await vraag("POST", "/vernietigingslijsten", { soort: "overbrenging", objecten: [blijvend] }, IB1)).json();
  await vraag("POST", `/vernietigingslijsten/${ob.id}/beoordeling`, { besluit: "goedkeuren" }, IB2);
  assert.equal((await vraag("POST", `/vernietigingslijsten/${ob.id}/uitvoeren`, {}, IB2)).json().fout, "overbrenging-onbevestigd");
  const obu = (await vraag("POST", `/vernietigingslijsten/${ob.id}/uitvoeren`, { archiefdienst: "Noord-Hollands Archief", kenmerk: "NHA-2026-0042" }, IB2)).json();
  assert.equal(obu.regels[0].uitkomst, "overgebracht");
  const over = (await vraag("GET", `/objecten/${blijvend}`)).json();
  assert.deepEqual(over.vernietigd, { op: over.vernietigd.op, soort: "overbrenging", lijst: ob.id, archiefdienst: "Noord-Hollands Archief", kenmerk: "NHA-2026-0042" });
  const alle = (await vraag("GET", "/vernietigingslijsten", undefined, IB1)).json().lijsten.map((x) => x.id);
  assert.ok(alle.includes(lijst.id) && alle.includes(ob.id));
});
