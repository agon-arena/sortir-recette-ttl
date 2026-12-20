// Tests hors réseau du nettoyage de recette. Aucun appel réel : faux réseau programmable.
// Les identifiants « de production » ci-dessous sont FICTIFS : les vrais ne sont jamais dans ce dépôt.
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { validateRegistry, decideEntry, run, loadProtected, makeRedactor, MAX_TTL_MS } from "./reaper.mjs";

const NOW = Date.parse("2026-12-21T12:00:00Z"), ORG = "orgfictiveaaaaaaaaaa";
const iso = ms => new Date(ms).toISOString(), H = 3600e3;
const SREF = "abcdefghijklmnopqrst", RID = "srv-abcdefghij0123456789";
const PROD = { version: 1,
  supabase: { ids: ["prodsupabaseaaaaaaaa", "prodsupabasebbbbbbbb"], names: ["Prod-App", "prod-veille"], allowed_orgs: [ORG] },
  render: { ids: ["srv-prodaaaaaaaaaaaaaaaa", "srv-prodbbbbbbbbbbbbbbbb"], names: ["prod-web", "prod-bot"], allowed_owners: ["tea-recetteaaaaaaaaaaaaa"] } };
const PROT_RAW = JSON.stringify(PROD), { prot: PROT } = loadProtected(PROT_RAW);
let n = 0; const t = async (name, f) => { await f(); n++; console.log("✓", name); };
const entry = (o = {}) => ({ kind: "supabase", name: "sortir-recette-test", id: SREF, registered_at: iso(NOW - 2 * H), expires_at: iso(NOW - H), ...o });
const reg = (resources, o = {}) => ({ resources, ...o });
const opts = (o = {}) => ({ now: NOW, finished: false, mode: "auto", prot: PROT, ...o });
const liveS = (o = {}) => ({ kind: "supabase", id: SREF, name: "sortir-recette-test", createdAt: iso(NOW - 2 * H), orgId: ORG, ...o });
const liveR = (o = {}) => ({ kind: "render", id: RID, name: "sortir-recette-svc", createdAt: iso(NOW - 2 * H), plan: "free", ownerId: "tea-recetteaaaaaaaaaaaaa", ...o });
const PRODUCTION = { supabase: { ids: PROD.supabase.ids }, render: { ids: PROD.render.ids } };

// Faux réseau : état mutable, journal des appels, pannes injectables.
function fakeNet({ supa = [], render = [], failDeleteTimes = 0, listFail = false, neverGone = false } = {}) {
  const state = { supa: [...supa], render: [...render] }, calls = [], issues = [];
  let delFails = failDeleteTimes;
  const J = (s, b) => new Response(b === undefined ? null : JSON.stringify(b), { status: s });
  const fetchImpl = async (url, opt) => {
    calls.push(`${opt.method} ${url}`);
    if (url.startsWith("https://api.github.com")) { if (opt.method === "POST") issues.push(JSON.parse(opt.body)); return J(200, []); }
    if (listFail && opt.method === "GET" && (url.endsWith("/v1/projects") || url.includes("/v1/services?"))) return J(503, { message: "panne" });
    if (url.endsWith("/v1/projects") && opt.method === "GET") return J(200, state.supa.map(p => ({ ref: p.id, name: p.name, created_at: p.createdAt, organization_id: p.orgId })));
    if (url.includes("/v1/services?")) return J(200, state.render.map((s, i) => ({ cursor: `c${i}`, service: { id: s.id, name: s.name, createdAt: s.createdAt, serviceDetails: { plan: s.plan }, ownerId: s.ownerId } })));
    const m = url.match(/\/v1\/(projects|services)\/([^/?]+)$/);
    if (m) {
      const list = m[1] === "projects" ? state.supa : state.render, i = list.findIndex(x => x.id === m[2]);
      if (opt.method === "DELETE") { if (delFails-- > 0) return J(500, {}); if (i < 0) return J(404, {}); if (!neverGone) list.splice(i, 1); return m[1] === "projects" ? J(200, {}) : J(204); }
      if (i < 0) return J(404, {});
      const x = list[i];
      return m[1] === "projects" ? J(200, { ref: x.id, name: x.name, created_at: x.createdAt, organization_id: x.orgId, status: "ACTIVE_HEALTHY" }) : J(200, { id: x.id, name: x.name });
    }
    return J(404, {});
  };
  return { fetchImpl, calls, issues, state };
}
const ENV = { SUPABASE_PAT: "sbp_jetonfictif1234567890", RENDER_API_KEY: "rnd_jetonfictif1234567890", GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "ghs_jetonfictif1234567890", REAPER_PROTECTED: PROT_RAW };
const go = (net, registry, o = {}) => { const logs = []; return run({ env: { ...ENV, ...(o.env || {}) }, fetchImpl: net.fetchImpl, now: o.now ?? NOW, log: l => { logs.push(l); o.logs?.push(l); }, sleep: async () => {}, registry }); };
const VR = (r, p = PROT) => validateRegistry(r, p);
const deletes = net => net.calls.filter(c => c.startsWith("DELETE"));

// --- Registre ---
await t("registre : inscrire un id de production invalide tout le registre", () => {
  for (const id of PRODUCTION.supabase.ids) assert.ok(VR(reg([entry({ id, name: "sortir-recette-x" })])).fatal.length);
  for (const id of PRODUCTION.render.ids) assert.ok(VR(reg([entry({ kind: "render", id, name: "sortir-recette-x" })])).fatal.length);
});
await t("registre : échéance manquante, illisible, avant inscription ou > 14 j refusée", () => {
  for (const e of [entry({ expires_at: undefined }), entry({ expires_at: "demain" }), entry({ expires_at: iso(NOW - 3 * H) }), entry({ expires_at: iso(NOW - 2 * H + MAX_TTL_MS + 1000) }), entry({ registered_at: null })])
    assert.ok(VR(reg([e])).fatal.length);
});
await t("registre : doublons, nom hors préfixe, format d'id inattendu, organisations absentes refusés", () => {
  assert.ok(VR(reg([entry(), entry({ id: "bbbbbbbbbbbbbbbbbbbb" })])).fatal.length);
  assert.ok(VR(reg([entry(), entry({ name: "sortir-recette-autre" })])).fatal.length);
  assert.ok(VR(reg([entry({ name: "agon-test" })])).fatal.length);
  assert.ok(VR(reg([entry({ id: "srv-xyz" })])).fatal.length);
  assert.ok(VR({ resources: [] }, null).fatal.length);
});

// --- Décision ---
await t("décision : production rencontrée sous un nom de recette → refus", () => {
  assert.equal(decideEntry(entry({ id: null }), [liveS({ id: PRODUCTION.supabase.ids[0] })], opts()).action, "refuse");
});
await t("décision : id inscrit mais nom différent chez le fournisseur → refus", () => {
  assert.equal(decideEntry(entry(), [liveS({ name: "sortir-recette-autre" })], opts()).action, "refuse");
});
await t("registre : projet Supabase sans identifiant refusé", () => {
  assert.ok(VR(reg([entry({ id: null })])).fatal.length);
});
await t("jeton Supabase limité au projet : liste globale refusée (403) tolérée, lecture par identifiant", async () => {
  const net = fakeNet({ supa: [liveS()] });
  const f = net.fetchImpl; net.fetchImpl = async (url, opt) => url.endsWith("/v1/projects") ? new Response("{}", { status: 403 }) : f(url, opt);
  const r = await go(net, reg([entry()]));
  assert.ok(r.ok, JSON.stringify(r.alerts)); assert.equal(net.state.supa.length, 0);
});
await t("décision : nom ambigu (2 ressources) ou ressource créée avant inscription → refus", () => {
  const e = entry({ id: null });
  assert.equal(decideEntry(e, [liveS(), liveS({ id: "bbbbbbbbbbbbbbbbbbbb" })], opts()).action, "refuse");
  assert.equal(decideEntry(e, [liveS({ createdAt: iso(NOW - 5 * H) })], opts()).action, "refuse");
});
await t("décision : organisation non autorisée, plan Render non gratuit ou inconnu, date illisible → refus", () => {
  assert.equal(decideEntry(entry(), [liveS({ orgId: "autre-organisation" })], opts()).action, "refuse");
  const r = entry({ kind: "render", id: RID, name: "sortir-recette-svc" });
  assert.equal(decideEntry(r, [liveR({ plan: "starter" })], opts()).action, "refuse");
  assert.equal(decideEntry(r, [liveR({ plan: undefined })], opts()).action, "refuse");
  assert.equal(decideEntry(entry(), [liveS({ createdAt: "?" })], opts()).action, "refuse");
});
await t("décision : service Render hors de l'espace de travail de recette → refus, même gratuit et bien nommé", () => {
  const r = entry({ kind: "render", id: RID, name: "sortir-recette-svc" });
  assert.equal(decideEntry(r, [liveR({ ownerId: "tea-prodaaaaaaaaaaaaaaaa" })], opts()).action, "refuse");
  assert.equal(decideEntry(r, [liveR({ ownerId: undefined })], opts()).action, "refuse");
  assert.equal(decideEntry(r, [liveR()], opts()).action, "delete");
});
await t("config protégée : espace de travail Render autorisé obligatoire", () => {
  assert.ok(loadProtected(JSON.stringify({ ...PROD, render: { ...PROD.render, allowed_owners: [] } })).error);
  assert.ok(loadProtected(JSON.stringify({ ...PROD, render: { ...PROD.render, allowed_owners: ["srv-x"] } })).error);
});
await t("décision : avant échéance conservée ; échéance, finished, delete-now → suppression", () => {
  const fut = entry({ expires_at: iso(NOW + H) });
  assert.equal(decideEntry(fut, [liveS()], opts()).action, "keep");
  assert.equal(decideEntry(fut, [liveS()], opts({ finished: true })).action, "delete");
  assert.equal(decideEntry(fut, [liveS()], opts({ mode: "delete-now" })).action, "delete");
  assert.equal(decideEntry(entry(), [liveS()], opts()).action, "delete");
});
await t("décision : plafond 14 j depuis la création lue dans l'API", () => {
  const e = entry({ registered_at: iso(NOW - MAX_TTL_MS - 2 * H), expires_at: iso(NOW - 3 * H) });
  assert.equal(decideEntry({ ...e, expires_at: iso(NOW + H) }, [liveS({ createdAt: iso(NOW - MAX_TTL_MS - H) })], opts()).action, "delete");
});
await t("décision : ressource absente → « absent » (idempotent)", () => {
  assert.equal(decideEntry(entry(), [], opts()).action, "absent");
});

// --- Bout en bout ---
await t("bout en bout : seules les ressources inscrites échues sont supprimées et vérifiées ; production intacte", async () => {
  const net = fakeNet({ supa: [liveS(), { kind: "supabase", id: PROD.supabase.ids[0], name: "Prod-App", createdAt: iso(0), orgId: ORG }],
    render: [liveR(), { kind: "render", id: PROD.render.ids[1], name: "prod-bot", createdAt: iso(0), plan: "free", ownerId: "tea-prodaaaaaaaaaaaaaaaa" }] });
  const r = await go(net, reg([entry(), entry({ kind: "render", id: RID, name: "sortir-recette-svc" })]));
  assert.ok(r.ok, JSON.stringify(r.alerts));
  assert.deepEqual(deletes(net).sort(), [`DELETE https://api.render.com/v1/services/${RID}`, `DELETE https://api.supabase.com/v1/projects/${SREF}`]);
  assert.equal(net.state.supa[0].name, "Prod-App"); assert.equal(net.state.render[0].name, "prod-bot");
});
await t("idempotence : deuxième exécution après suppression = absent, aucun DELETE, pas d'alerte", async () => {
  const net = fakeNet({ supa: [liveS()] });
  await go(net, reg([entry()]));
  const before = deletes(net).length; const r = await go(net, reg([entry()]));
  assert.ok(r.ok); assert.equal(deletes(net).length, before); assert.equal(r.report[0].action, "absent");
});
await t("échec de suppression : alerte + issue, puis réussite à l'exécution suivante (reprise)", async () => {
  const net = fakeNet({ supa: [liveS()], failDeleteTimes: 1 });
  const r1 = await go(net, reg([entry()]));
  assert.equal(r1.ok, false); assert.equal(net.issues.length, 1); assert.match(net.issues[0].title, /ALERTE/);
  const r2 = await go(net, reg([entry()]));
  assert.ok(r2.ok); assert.equal(net.state.supa.length, 0);
});
await t("échéance dépassée et suppression impossible : alerte « ÉCHÉANCE DÉPASSÉE »", async () => {
  const net = fakeNet({ supa: [liveS()], failDeleteTimes: 99 });
  const r = await go(net, reg([entry()]), { now: NOW + 2 * H });
  assert.equal(r.ok, false); assert.ok(r.alerts.some(a => /ÉCHÉANCE DÉPASSÉE/.test(a)));
});
await t("disparition non constatée après DELETE : alerte (pas de faux succès)", async () => {
  const net = fakeNet({ supa: [liveS()], neverGone: true });
  const r = await go(net, reg([entry()]));
  assert.equal(r.ok, false); assert.ok(r.alerts.some(a => /disparition non constatée/.test(a)));
});
await t("panne d'inventaire : aucune suppression, alerte, nouvelle tentative prévue", async () => {
  const net = fakeNet({ supa: [liveS()], listFail: true });
  const r = await go(net, reg([entry()]));
  assert.equal(r.ok, false); assert.equal(deletes(net).length, 0);
});
await t("jetons manquants : alerte si ressources inscrites, silence si registre vide", async () => {
  const net = fakeNet({ supa: [liveS()] });
  assert.equal((await go(net, reg([entry()]), { env: { SUPABASE_PAT: "" } })).ok, false);
  assert.equal((await go(net, reg([]), { env: { SUPABASE_PAT: "", RENDER_API_KEY: "" } })).ok, true);
  assert.equal(deletes(net).length, 0);
});
await t("registre invalide : aucune suppression même pour une entrée valide voisine", async () => {
  const net = fakeNet({ supa: [liveS()] });
  const r = await go(net, reg([entry(), entry({ kind: "render", id: PROD.render.ids[0], name: "sortir-recette-x" })]));
  assert.equal(r.ok, false); assert.equal(deletes(net).length, 0);
});
await t("ressource de recette non inscrite : signalée, jamais supprimée", async () => {
  const net = fakeNet({ supa: [liveS(), liveS({ id: "cccccccccccccccccccc", name: "sortir-recette-orpheline" })] });
  const r = await go(net, reg([entry({ expires_at: iso(NOW + H) })]));
  assert.equal(r.ok, false); assert.equal(deletes(net).length, 0); assert.ok(r.alerts.some(a => /non inscrite/.test(a)));
});
await t("interruption entre création et inscription de l'id : rattachement par nom unique créé après inscription", async () => {
  const net = fakeNet({ render: [liveR()] });
  const r = await go(net, reg([entry({ kind: "render", id: null, name: "sortir-recette-svc" })]));
  assert.ok(r.ok, JSON.stringify(r.alerts)); assert.equal(net.state.render.length, 0);
});
await t("essai à blanc : aucune suppression", async () => {
  const net = fakeNet({ supa: [liveS()] });
  const r = await go(net, reg([entry()]), { env: { REAPER_DRY_RUN: "1" } });
  assert.ok(r.ok); assert.equal(deletes(net).length, 0); assert.equal(r.report[0].dryRun, true);
});
// --- Configuration publique ---
await t("config protégée absente : aucune suppression, alerte si ressources inscrites, silence sinon", async () => {
  const net = fakeNet({ supa: [liveS()] });
  const r = await go(net, reg([entry()]), { env: { REAPER_PROTECTED: "" } });
  assert.equal(r.ok, false); assert.equal(deletes(net).length, 0);
  assert.equal((await go(net, reg([]), { env: { REAPER_PROTECTED: "" } })).ok, true);
  assert.equal(net.calls.filter(c => !c.includes("api.github.com")).length, 0);
});
await t("config protégée invalide (JSON, version, listes vides, formats) : refusée", () => {
  const bad = ["{", JSON.stringify({ ...PROD, version: 2 }), JSON.stringify({ ...PROD, supabase: { ...PROD.supabase, ids: [] } }),
    JSON.stringify({ ...PROD, render: { ...PROD.render, ids: ["srv-court"] } }), JSON.stringify({ ...PROD, supabase: { ...PROD.supabase, allowed_orgs: [] } }),
    JSON.stringify({ ...PROD, render: { ...PROD.render, names: [] } })];
  for (const b of bad) assert.ok(loadProtected(b).error, b.slice(0, 40));
  assert.ok(loadProtected(PROT_RAW).prot);
});
await t("journaux et issues : jamais d'identifiant protégé, d'organisation ni de jeton", async () => {
  const logs = [];
  const net = fakeNet({ supa: [liveS({ id: PROD.supabase.ids[0] }), liveS({ id: "cccccccccccccccccccc", name: "sortir-recette-orpheline" })],
    render: [liveR({ id: PROD.render.ids[0], name: "prod-web" })], failDeleteTimes: 99 });
  const r = await go(net, reg([entry({ id: "dddddddddddddddddddd" }), entry({ kind: "render", id: null, name: "prod-web-x".replace("prod-web-x", "sortir-recette-svc") })]), { logs });
  const text = [...logs, ...r.alerts, ...net.issues.map(i => i.body + i.title)].join("\n");
  for (const v of [...PROD.supabase.ids, ...PROD.render.ids, ORG, ENV.SUPABASE_PAT, ENV.RENDER_API_KEY, ENV.GITHUB_TOKEN, "Prod-App", "prod-web"]) assert.ok(!text.includes(v), `fuite : ${v}`);
  assert.ok(!/sbp_|rnd_|ghs_/.test(text));
  assert.equal(deletes(net).length, 0);
});
await t("masqueur : motifs de jetons et valeurs protégées masqués, casse comprise", () => {
  const red = makeRedactor(PROT, ["valeur-secrete"]);
  const out = red(`x sbp_abcdefghij123 rnd_ABCDEFGH1234 ghp_abcdefgh1234 ${PROD.render.ids[0]} PROD-APP valeur-secrete ${ORG}`);
  assert.ok(!/sbp_|rnd_|ghp_|srv-prod|PROD-APP|valeur-secrete|orgfictive/i.test(out), out);
});
await t("GitHub Actions : chaque identifiant protégé est déclaré à masquer (::add-mask::)", async () => {
  const raw = [];
  await run({ env: { ...ENV, GITHUB_ACTIONS: "true" }, fetchImpl: fakeNet().fetchImpl, now: NOW, log: l => raw.push(l), sleep: async () => {}, registry: reg([]) });
  for (const v of [...PROD.supabase.ids, ...PROD.render.ids, ORG, ...PROD.render.allowed_owners]) assert.ok(raw.includes(`::add-mask::${v}`));
});
await t("alerte : une issue homonyme ouverte par un tiers n'est pas réutilisée", async () => {
  const posts = [];
  const J = (s, b) => new Response(JSON.stringify(b), { status: s });
  const fetchImpl = async (url, opt) => {
    if (url.includes("api.github.com")) { if (opt.method === "POST") posts.push(url); return J(200, [{ number: 7, title: "ALERTE nettoyage recette SORTIR", user: { login: "inconnu" } }]); }
    return J(503, {});
  };
  await run({ env: ENV, fetchImpl, now: NOW, log: () => {}, sleep: async () => {}, registry: reg([entry()]) });
  assert.deepEqual(posts, ["https://api.github.com/repos/o/r/issues"]);
});
await t("dépôt public : aucun identifiant réel de production ni motif de jeton dans les fichiers", () => {
  const H_PROD = new Set(["ad00f5847ca1d4cc9bfe6d0faa925ed18aad683e3ad7fac7cffc95bb994003ba", "5306c2baab118bc7e3cfdc336f37e5a3aa6da9493ae2102f7942a98f28a66dfa",
    "c684e587731fdb1344e08b6503774c768f074e07188ce3c9a775cb85e336ebe3", "2dc201e0a38a5ac5fe9987133b7062d0fc7762c38d2978f587a56a810af038ad",
    "47b7c237413cc750c4abf6a9464ffd1a1ac8632352555c264ecec07acaf6dbc1", "81f10dbbb8af3256b2d2c23b99c8411cdf6b77a6e7eaed31aae8b6b156338768"]);
  const files = ["reaper.mjs", "targets.json", "README.md", "install-secret.sh", ".github/workflows/reaper.yml"].filter(f => fs.existsSync(f));
  for (const f of files) {
    const txt = fs.readFileSync(f, "utf8");
    for (const w of txt.match(/srv-[a-z0-9]{20}|\b[a-z]{20}\b/g) || []) assert.ok(!H_PROD.has(crypto.createHash("sha256").update(w).digest("hex")), `identifiant de production dans ${f}`);
    assert.ok(!/sbp_[A-Za-z0-9]{16,}|rnd_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{20,}\./.test(txt), `motif de jeton dans ${f}`);
  }
});
await t("workflow : secrets lus uniquement via l'environnement « reaper » (réservé à main)", () => {
  const y = fs.readFileSync(".github/workflows/reaper.yml", "utf8");
  assert.match(y, /^\s+environment:\s*reaper\s*$/m);
  assert.ok(!/pull_request_target/.test(y));
});
await t("scripts d'installation : jamais de secret en argument, traçage désactivé, presse-papiers vidé", () => {
  for (const f of ["install-secret.sh", "install-selfdestruct.sh"]) {
    const s = fs.readFileSync(f, "utf8");
    assert.match(s, /set \+x \+v/);
    assert.ok(!/--body/.test(s), f + " : gh --body interdit");
    assert.ok(!/Authorization: Bearer \$/.test(s.replace(/printf 'header = "Authorization: Bearer %s"\\n'/, "")), f + " : en-tête en argument");
  }
  const i = fs.readFileSync("install-secret.sh", "utf8");
  assert.match(i, /trap 'pbcopy <\/dev\/null/);
  assert.match(i, /gh secret set "\$NAME" --repo "\$REPO" --env "\$ENV_NAME"/);
});
await t("workflow : permissions minimales, aucun déclencheur externe, actions épinglées par SHA, runner standard", () => {
  const y = fs.readFileSync(".github/workflows/reaper.yml", "utf8");
  assert.match(y, /^permissions: \{\}$/m);
  assert.ok(!/pull_request|issue_comment|issues:\s*\n\s*types|workflow_run|repository_dispatch|fork/.test(y.replace(/#.*$/gm, "")));
  for (const u of y.match(/uses:\s*\S+/g) || []) assert.match(u, /@[0-9a-f]{40}$/);
  assert.deepEqual([...new Set(y.match(/runs-on:\s*\S+/g))], ["runs-on: ubuntu-latest"]);
  assert.match(y, /contents: read/); assert.match(y, /issues: write/);
  assert.ok(!/write-all|contents: write|actions: write|secrets: /.test(y));
});
await t("registre public : forme valide, aucune organisation ni identifiant de production", () => {
  const r = JSON.parse(fs.readFileSync("targets.json", "utf8"));
  assert.ok(Array.isArray(r.resources)); assert.equal(r.allowed_supabase_orgs, undefined);
  assert.deepEqual(VR(r).fatal, []);
});

console.log(`${n} réussis`);
