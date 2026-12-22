// Tests hors réseau de la sentinelle.
import assert from "node:assert/strict";
import fs from "node:fs";
import { probe, judge, run, GRACE_MS } from "./sentinelle.mjs";
const NOW = Date.parse("2026-12-30T12:00:00Z"), H = 3600e3, iso = ms => new Date(ms).toISOString();
let n = 0; const t = async (name, f) => { await f(); n++; console.log("✓", name); };
const S = { kind: "supabase", name: "sortir-recette-x", id: "abcdefghijklmnopqrst", expires_at: iso(NOW - 4 * H) };
const R = { kind: "render", name: "sortir-recette-web", url: "https://sortir-recette-web.onrender.com", expires_at: iso(NOW - 4 * H) };
const nx = async () => { throw Object.assign(Error("x"), { code: "ENOTFOUND" }); };
const res = (status, h = {}) => async () => new Response("", { status, headers: h });
await t("Supabase supprimé : NXDOMAIN = absent", async () => assert.equal((await probe(S, { resolve: nx })).state, "absent"));
await t("Supabase vivant : résolu = présent", async () => assert.equal((await probe(S, { resolve: async () => ["1.2.3.4"] })).state, "présent"));
await t("DNS en panne (SERVFAIL) : inconnu, jamais absent", async () => assert.equal((await probe(S, { resolve: async () => { throw Object.assign(Error(), { code: "ESERVFAIL" }); } })).state, "inconnu"));
await t("Render supprimé : 404 no-server = absent", async () => assert.equal((await probe(R, { fetchImpl: res(404, { "x-render-routing": "no-server" }) })).state, "absent"));
await t("Render : 404 applicatif ≠ absent", async () => assert.equal((await probe(R, { fetchImpl: res(404) })).state, "présent"));
await t("Render : URL hors préfixe refusée", async () => assert.equal((await probe({ ...R, url: "https://agon.onrender.com" }, { fetchImpl: res(200) })).state, "inconnu"));
await t("avant échéance + 3 h : aucune alerte", () => assert.equal(judge({ ...S, expires_at: iso(NOW - GRACE_MS + H) }, { state: "présent", detail: "" }, NOW), null));
await t("après échéance + 3 h : présent ou inconnu = alerte", () => {
  assert.match(judge(S, { state: "présent", detail: "" }, NOW), /dépassée/);
  assert.match(judge(S, { state: "inconnu", detail: "" }, NOW), /dépassée/);
  assert.equal(judge(S, { state: "absent", detail: "" }, NOW), null);
});
await t("registre déclaré terminé : alerte 3 h après finished_at même avant l'échéance", () => {
  const e = { ...S, expires_at: iso(NOW + 5 * 24 * H) };
  assert.match(judge(e, { state: "présent", detail: "" }, NOW, NOW - 4 * H), /dépassée/);
  assert.equal(judge(e, { state: "présent", detail: "" }, NOW, NOW - 2 * H), null);
});
await t("nettoyage GitHub muet depuis 26 h avec registre non vide : alerte", async () => {
  const a = await run({ registry: { resources: [{ ...S, expires_at: iso(NOW + 24 * H) }] }, now: NOW, lastReaperSuccess: NOW - 27 * H, probeImpl: async () => ({ state: "présent", detail: "" }), log: () => {} });
  assert.equal(a.length, 1); assert.match(a[0], /26 h/);
  assert.equal((await run({ registry: { resources: [] }, now: NOW, lastReaperSuccess: null, log: () => {} })).length, 0);
});
await t("workflow : aucun secret, aucun déclencheur externe, action épinglée", () => {
  const w = fs.readFileSync(new URL("./.github/workflows/sentinelle.yml", import.meta.url), "utf8");
  assert.doesNotMatch(w, /secrets\./); assert.doesNotMatch(w, /pull_request|issue_comment|workflow_run|repository_dispatch/);
  assert.match(w, /actions\/checkout@[0-9a-f]{40}/); assert.match(w, /permissions: \{\}/); assert.doesNotMatch(w, /environment:/);
});
console.log(`\n${n} tests réussis`);
