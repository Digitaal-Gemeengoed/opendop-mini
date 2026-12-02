// De zoekindex vanzelf bijhouden (migratie 019): na het aanzetten komt alles
// erin, een wijziging volgt, en een nieuwe of lege index (een verloren volume)
// wordt opnieuw gevuld. Met een index in het geheugen.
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
import { verwerkRonde, maakVerwerkers, houZoekindexBij } from "../dist/worker.js";
import { GeenZoekindex } from "../dist/zoekindex.js";
import { standaardConfig } from "@digitaalgemeengoed/oa-contract";

const BEHEER = process.env.TEST_DATABASE_URL_BEHEER;
const APP = process.env.TEST_DATABASE_URL;
const overslaan = !BEHEER || !APP;
const SLEUTEL = "test-dienstsleutel-0123456789";
const G = "noordwijk";
let app, map, beheer, middelen;
const IB = { sub: "zi-ib", naam: "Ingrid", beheerder: true };
const MW = { sub: "zi-mw", naam: "Mieke" };
const kop = (actor) => ({ "x-oa-dienstsleutel": SLEUTEL, "x-oa-gemeente": G, "x-oa-actor": Buffer.from(JSON.stringify({ niveau: 1, ...actor })).toString("base64url") });
const vraag = (method, url, payload, actor = MW) => app.inject({ method, url, headers: kop(actor), payload });
const html = (s) => ({ formaat: "html", mediaType: "text/html", codering: "tekst", data: s });
const md = (titel) => ({ titel, vertrouwelijkheidaanduiding: "intern", auteur: "Team", creatiedatum: "2026-05-01", status: "in bewerking" });

/** Een zoekindex in het geheugen, per gemeente; "leegmaken" doet wat een verloren volume doet. */
class Geheugenindex {
  soort = "opensearch";
  docs = new Map();
  uuid = new Map();
  key = (g, id) => `${g}/${id}`;
  async indexeer(g, d) { this.docs.set(this.key(g, d.identificatie), d); }
  async verwijder(g, id) { this.docs.delete(this.key(g, id)); }
  async zoek() { return []; }
  async kenmerk(g) { if (!this.uuid.has(g)) this.uuid.set(g, `uuid-${g}-${Math.random()}`); return this.uuid.get(g); }
  leegmaken() { this.docs.clear(); this.uuid.clear(); }
  van(g) { return [...this.docs.keys()].filter((k) => k.startsWith(`${g}/`)).map((k) => k.slice(g.length + 1)); }
}

before(async () => {
  if (overslaan) return;
  await migreer(BEHEER, { gemeenten: [{ id: G, naam: "Gemeente Noordwijk" }] });
  try { huidigePool(); } catch { maakPool(APP); }
  map = await mkdtemp(join(tmpdir(), "oa-zibij-"));
  middelen = { opslag: new LokaleOpslag(join(map, "o")), sleutelbeheer: new LokaalSleutelbeheer(join(map, "s")), maxBytes: 1024 * 1024 };
  app = bouwServer({ middelen, zoekindex: new GeenZoekindex(), dienstsleutel: SLEUTEL, log: false });
  beheer = new pg.Pool({ connectionString: BEHEER });
  // De outbox leegmaken zonder index (zoals vóór het aanzetten).
  await verwerkRonde(beheer, maakVerwerkers(beheer, middelen, new GeenZoekindex()), 1000);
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

// Bijhouden tot er niets meer te doen is. (Andere testbestanden laten stukken achter
// waarvan de opslag weg is: die slaat het bijhouden over, en probeert ze later opnieuw.)
const alles = async (index) => {
  let r, rondes = 0;
  do { r = await houZoekindexBij(beheer, middelen, index, { perRonde: 10 }); rondes++; } while (r.achterstand > 0 && rondes < 300);
  return r;
};
const stand = async (ids) => (await beheer.query("SELECT bool_and(geindexeerd = laatste_volgnummer) AS ok FROM objecten WHERE identificatie = ANY($1::uuid[])", [ids])).rows[0].ok;

test("na het aanzetten: alles erin (ook wat er al was), persoonlijk niet; daarna niets meer te doen", { skip: overslaan }, async () => {
  const a = (await vraag("POST", "/objecten", { objecttype: "document", metadata: md("Indexproef A"), inhoud: html("<p>appelboom aan de Zeeweg</p>") })).json().identificatie;
  const b = (await vraag("POST", "/objecten", { objecttype: "document", metadata: md("Indexproef B"), inhoud: html("<p>perenboom</p>") })).json().identificatie;
  const p = (await vraag("POST", "/objecten", { objecttype: "document", aard: "persoonlijk", metadata: {}, inhoud: html("<p>eigen</p>") })).json().identificatie;
  // Zonder index deed de outbox niets: de stukken staan er nog niet in.
  await verwerkRonde(beheer, maakVerwerkers(beheer, middelen, new GeenZoekindex()), 1000);
  const index = new Geheugenindex();
  await alles(index);
  assert.equal(await stand([a, b, p]), true, "ook het persoonlijke stuk is bijgehouden (eruit)");
  const erin = index.van(G);
  assert.ok(erin.includes(a) && erin.includes(b));
  assert.ok(!erin.includes(p), "persoonlijk niet");
  assert.match(index.docs.get(`${G}/${a}`).tekst, /appelboom/);
  assert.equal((await houZoekindexBij(beheer, middelen, index)).bijgewerkt, 0, "niets meer te doen");
  globalThis.__proef = { index, a, b };
});

test("een wijziging volgt; een nieuwe of lege index (verloren volume) wordt opnieuw gevuld", { skip: overslaan }, async () => {
  const { index, a, b } = globalThis.__proef;
  const o = (await vraag("GET", `/objecten/${a}`)).json();
  assert.equal((await vraag("POST", `/objecten/${a}/versies`, { inhoud: html("<p>kersenboom</p>"), verwachteVolgnummer: o.volgnummer })).statusCode, 201);
  let r = await houZoekindexBij(beheer, middelen, index);
  assert.equal(r.bijgewerkt, 1);
  assert.match(index.docs.get(`${G}/${a}`).tekst, /kersenboom/);
  index.leegmaken();
  r = await houZoekindexBij(beheer, middelen, index, { perRonde: 1000 });
  assert.ok(r.opnieuw.includes(G));
  assert.ok(index.van(G).includes(a) && index.van(G).includes(b), "alles weer erin");
  assert.equal(await stand([a, b]), true);
});

test("de outbox onthoudt ook wat hij indexeerde: daarna geen dubbel werk", { skip: overslaan }, async () => {
  const { index } = globalThis.__proef;
  const c = (await vraag("POST", "/objecten", { objecttype: "document", metadata: md("Indexproef C"), inhoud: html("<p>notenboom</p>") })).json().identificatie;
  await verwerkRonde(beheer, maakVerwerkers(beheer, middelen, index), 1000);
  assert.ok(index.van(G).includes(c));
  assert.equal((await houZoekindexBij(beheer, middelen, index, { kenmerkControleren: false })).bijgewerkt, 0);
});
