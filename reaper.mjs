// Suppression à échéance des ressources TEMPORAIRES de recette SORTIR (GitHub Actions, dépôt public).
//
// Principes :
//  - Seules les ressources INSCRITES dans targets.json (registre public) peuvent être supprimées.
//  - Les identifiants de production ne figurent PAS dans ce dépôt : ils sont fournis par le
//    secret REAPER_PROTECTED (JSON). Sans configuration protégée valide : AUCUNE suppression.
//    Une inscription ou une ressource qui correspond à la production = refus (et registre invalide
//    si c'est l'inscription elle-même).
//  - Toute ambiguïté (nom en double, nom différent pour un id, date illisible, organisation
//    non autorisée, plan Render non gratuit…) = refus + alerte, jamais suppression.
//  - Échéance obligatoire par inscription, ≤ inscription + 14 j ; échéance effective aussi
//    plafonnée à création LUE DANS L'API + 14 j.
//  - Idempotent : une ressource déjà absente est « absente », pas une erreur.
//  - Échec, échéance dépassée, ressource de recette non inscrite = alerte (issue GitHub + échec
//    du job) ; chaque exécution suivante retente.
//  - Journaux et issues publics : tout texte émis passe par un masqueur (identifiants protégés,
//    jetons, motifs de jetons) et les identifiants de recette sont abrégés.
import fs from "node:fs";

export const NAME_PREFIX = "sortir-recette-";
export const MAX_TTL_MS = 14 * 24 * 3600e3;
export const OVERDUE_GRACE_MS = 2 * 3600e3;
export const ID_FORMAT = Object.freeze({ supabase: /^[a-z]{20}$/, render: /^srv-[a-z0-9]{20}$/ });
const ORG_FORMAT = /^[a-z0-9-]{8,64}$/;
const OWNER_FORMAT = /^(tea|usr)-[a-z0-9]{20}$/;
const SUPA = "https://api.supabase.com/v1", RENDER = "https://api.render.com/v1";
const TOKEN_PATTERNS = [/sbp_[A-Za-z0-9_]{8,}/g, /rnd_[A-Za-z0-9]{8,}/g, /gh[pousr]_[A-Za-z0-9]{8,}/g, /github_pat_[A-Za-z0-9_]{8,}/g, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g];

// --- Configuration protégée (secret REAPER_PROTECTED) ---
export function loadProtected(raw) {
  if (!raw || typeof raw !== "string") return { error: "configuration protégée absente" };
  let c; try { c = JSON.parse(raw); } catch { return { error: "configuration protégée illisible" }; }
  const s = c?.supabase, r = c?.render;
  const okList = (a, re) => Array.isArray(a) && a.length > 0 && a.every(x => typeof x === "string" && (!re || re.test(x)));
  if (c?.version !== 1) return { error: "configuration protégée : version attendue 1" };
  if (!okList(s?.ids, ID_FORMAT.supabase)) return { error: "configuration protégée : supabase.ids invalide" };
  if (!okList(s?.names)) return { error: "configuration protégée : supabase.names invalide" };
  if (!okList(s?.allowed_orgs, ORG_FORMAT)) return { error: "configuration protégée : supabase.allowed_orgs invalide" };
  if (!okList(r?.ids, ID_FORMAT.render)) return { error: "configuration protégée : render.ids invalide" };
  if (!okList(r?.names)) return { error: "configuration protégée : render.names invalide" };
  if (!okList(r?.allowed_owners, OWNER_FORMAT)) return { error: "configuration protégée : render.allowed_owners invalide" };
  const low = a => Object.freeze(a.map(x => x.trim().toLowerCase()));
  return { prot: Object.freeze({ supabase: Object.freeze({ ids: Object.freeze([...s.ids]), names: low(s.names), allowedOrgs: Object.freeze([...s.allowed_orgs]) }), render: Object.freeze({ ids: Object.freeze([...r.ids]), names: low(r.names), allowedOwners: Object.freeze([...r.allowed_owners]) }) }) };
}

export const isProtected = (prot, kind, id, name) => !prot || !prot[kind] ||
  prot[kind].ids.includes(id) || prot[kind].names.includes(String(name || "").trim().toLowerCase());

export function makeRedactor(prot, secrets = []) {
  const values = [...(prot ? [...prot.supabase.ids, ...prot.render.ids, ...prot.supabase.allowedOrgs, ...prot.render.allowedOwners, ...prot.supabase.names, ...prot.render.names] : []), ...secrets]
    .filter(v => typeof v === "string" && v.length >= 3).sort((a, b) => b.length - a.length);
  return text => {
    let out = String(text);
    for (const re of TOKEN_PATTERNS) out = out.replace(re, "[jeton masqué]");
    for (const v of values) out = out.split(v).join("[masqué]");
    // Insensible à la casse pour les noms de production.
    for (const v of values) out = out.replace(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[masqué]");
    return out;
  };
}
export const shortId = id => (id ? `${String(id).slice(0, 6)}…` : null);

// --- Registre public ---
export function validateRegistry(reg, prot) {
  const fatal = [];
  if (!prot) return { entries: [], fatal: ["configuration protégée indisponible : aucune suppression"] };
  if (!reg || typeof reg !== "object") return { entries: [], fatal: ["registre illisible"] };
  const list = reg.resources ?? [];
  if (!Array.isArray(list)) return { entries: [], fatal: ["resources doit être une liste"] };
  const names = new Set(), ids = new Set();
  list.forEach((e, i) => {
    const at = `resources[${i}]`;
    if (!e || !["supabase", "render"].includes(e.kind)) return fatal.push(`${at} : kind invalide`);
    if (typeof e.name !== "string" || !e.name.startsWith(NAME_PREFIX) || e.name.length < NAME_PREFIX.length + 3) fatal.push(`${at} : nom hors préfixe`);
    if (isProtected(prot, e.kind, e.id, e.name)) fatal.push(`${at} : vise une ressource de PRODUCTION`);
    if (e.id != null && !ID_FORMAT[e.kind].test(e.id)) fatal.push(`${at} : identifiant au format inattendu`);
    if (e.kind === "supabase" && !e.id) fatal.push(`${at} : un projet Supabase doit être inscrit avec son identifiant`);
    const r0 = Date.parse(e.registered_at), exp = Date.parse(e.expires_at);
    if (!Number.isFinite(r0)) fatal.push(`${at} : registered_at manquant ou illisible`);
    if (!Number.isFinite(exp)) fatal.push(`${at} : expires_at manquant ou illisible`);
    if (Number.isFinite(r0) && Number.isFinite(exp) && (exp <= r0 || exp - r0 > MAX_TTL_MS)) fatal.push(`${at} : expires_at hors de ]registered_at ; registered_at + 14 j]`);
    const nk = `${e.kind}:${e.name}`; if (names.has(nk)) fatal.push(`${at} : nom inscrit deux fois`); names.add(nk);
    if (e.id) { const ik = `${e.kind}:${e.id}`; if (ids.has(ik)) fatal.push(`${at} : id inscrit deux fois`); ids.add(ik); }
  });
  return { entries: fatal.length ? [] : list, fatal };
}

// Décision pour une inscription, au vu des ressources réellement listées par les API.
export function decideEntry(entry, live, { now, finished, mode, prot }) {
  if (!prot) return { action: "refuse", alert: "configuration protégée indisponible" };
  const ofKind = live.filter(r => r.kind === entry.kind);
  let match;
  if (entry.id) {
    match = ofKind.find(r => r.id === entry.id);
    if (match && match.name !== entry.name) return { action: "refuse", alert: `inscription ${entry.name} : le fournisseur donne un autre nom pour cet id` };
    if (!match && ofKind.some(r => r.name === entry.name)) return { action: "refuse", alert: `inscription ${entry.name} : nom présent sous un autre id` };
  } else {
    const same = ofKind.filter(r => r.name === entry.name);
    if (same.length > 1) return { action: "refuse", alert: `inscription ${entry.name} : nom ambigu (${same.length} ressources)` };
    match = same[0];
    if (match && !(Date.parse(match.createdAt) >= Date.parse(entry.registered_at) - 10 * 60e3)) return { action: "refuse", alert: `inscription ${entry.name} : ressource créée avant son inscription` };
  }
  if (!match) return { action: "absent" };
  if (isProtected(prot, match.kind, match.id, match.name)) return { action: "refuse", alert: `inscription ${entry.name} : correspond à une ressource de PRODUCTION`, match };
  if (match.kind === "supabase" && !prot.supabase.allowedOrgs.includes(match.orgId)) return { action: "refuse", alert: `inscription ${entry.name} : organisation non autorisée`, match };
  if (match.kind === "render" && match.plan !== "free") return { action: "refuse", alert: `inscription ${entry.name} : service non gratuit ou plan inconnu`, match };
  if (match.kind === "render" && !prot.render.allowedOwners.includes(match.ownerId)) return { action: "refuse", alert: `inscription ${entry.name} : service hors de l'espace de travail de recette`, match };
  const created = Date.parse(match.createdAt);
  if (!Number.isFinite(created)) return { action: "refuse", alert: `inscription ${entry.name} : date de création illisible`, match };
  const deadline = Math.min(Date.parse(entry.expires_at), created + MAX_TTL_MS);
  const due = now >= deadline || finished === true || mode === "delete-now";
  return { action: due ? "delete" : "keep", match, deadline: new Date(deadline).toISOString(), overdue: now >= deadline + OVERDUE_GRACE_MS };
}

async function call(url, { method = "GET", token, fetchImpl, body }) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (body) headers["Content-Type"] = "application/json";
  const r = await fetchImpl(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: r.status, body: json };
}

// Jeton Supabase limité aux projets de recette : lecture projet par projet (GET /v1/projects/{ref}).
// La liste globale (droit « Projects (account-wide) ») est facultative : si elle est refusée,
// seule la détection des projets de recette non inscrits est sautée.
export async function listSupabase({ token, fetchImpl, refs = [] }) {
  const out = new Map();
  for (const ref of refs) {
    const r = await call(`${SUPA}/projects/${ref}`, { token, fetchImpl });
    if (r.status === 404) continue;
    if (r.status !== 200 || !r.body) throw new Error(`Supabase : lecture d'un projet inscrit HTTP ${r.status}`);
    const p = r.body; out.set(p.ref || p.id, { kind: "supabase", id: p.ref || p.id, name: p.name, createdAt: p.created_at, orgId: p.organization_id, status: p.status });
  }
  const l = await call(`${SUPA}/projects`, { token, fetchImpl });
  let listed = false;
  if (l.status === 200 && Array.isArray(l.body)) { listed = true; for (const p of l.body) { const id = p.ref || p.id; if (!out.has(id)) out.set(id, { kind: "supabase", id, name: p.name, createdAt: p.created_at, orgId: p.organization_id, status: p.status }); } }
  else if (![401, 403].includes(l.status)) throw new Error(`Supabase : liste des projets HTTP ${l.status}`);
  return Object.assign([...out.values()], { listed });
}

export async function listRender({ token, fetchImpl }) {
  const out = []; let cursor = "";
  for (let page = 0; page < 20; page++) {
    const r = await call(`${RENDER}/services?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { token, fetchImpl });
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`Render : liste des services HTTP ${r.status}`);
    for (const row of r.body) { const s = row.service || row; out.push({ kind: "render", id: s.id, name: s.name, createdAt: s.createdAt, plan: s.serviceDetails?.plan, ownerId: s.ownerId }); }
    if (r.body.length < 100) break;
    cursor = r.body[r.body.length - 1].cursor; if (!cursor) break;
  }
  return out;
}

async function removeAndVerify(res, { prot, tokens, fetchImpl, sleep, verifyTries = 30 }) {
  if (isProtected(prot, res.kind, res.id, res.name) || !String(res.name).startsWith(NAME_PREFIX) || !ID_FORMAT[res.kind].test(res.id)) throw new Error("REFUS de suppression (garde finale)");
  const url = res.kind === "supabase" ? `${SUPA}/projects/${res.id}` : `${RENDER}/services/${res.id}`;
  const token = tokens[res.kind];
  const d = await call(url, { method: "DELETE", token, fetchImpl });
  if (![200, 202, 204, 404].includes(d.status)) throw new Error(`suppression HTTP ${d.status}`);
  for (let i = 0; i < verifyTries; i++) {
    const g = await call(url, { token, fetchImpl });
    if (g.status === 404) return { deleted: true, verified: true };
    await sleep(10000);
  }
  throw new Error("disparition non constatée après 5 min");
}

async function alertIssue(lines, { env, fetchImpl, redact }) {
  const repo = env.GITHUB_REPOSITORY, token = env.GITHUB_TOKEN;
  if (!repo || !token) return;
  const title = "ALERTE nettoyage recette SORTIR";
  const body = redact(`Exécution ${env.GITHUB_RUN_ID || "?"} — ${new Date().toISOString()}\n\n${lines.map(l => `- ${l}`).join("\n")}`);
  const gh = (path, opt = {}) => call(`https://api.github.com/repos/${repo}${path}`, { token, fetchImpl, ...opt });
  const open = await gh(`/issues?state=open&per_page=100`);
  // Seule une issue ouverte par le workflow lui-même est réutilisée (pas celle d'un tiers).
  const existing = Array.isArray(open.body) ? open.body.find(i => i.title === title && i.user?.login === "github-actions[bot]") : null;
  if (existing) await gh(`/issues/${existing.number}/comments`, { method: "POST", body: { body } });
  else await gh(`/issues`, { method: "POST", body: { title, body } });
}

export async function run({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now(), log: rawLog = console.log, sleep = ms => new Promise(r => setTimeout(r, ms)), registry } = {}) {
  const { prot, error: protError } = loadProtected(env.REAPER_PROTECTED);
  const tokens = { supabase: env.SUPABASE_PAT, render: env.RENDER_API_KEY };
  const redact = makeRedactor(prot, [tokens.supabase, tokens.render, env.GITHUB_TOKEN, env.REAPER_PROTECTED]);
  const log = s => rawLog(redact(s));
  if (prot && env.GITHUB_ACTIONS === "true") for (const v of [...prot.supabase.ids, ...prot.render.ids, ...prot.supabase.allowedOrgs, ...prot.render.allowedOwners]) rawLog(`::add-mask::${v}`);
  const reg = registry ?? JSON.parse(fs.readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
  const mode = env.REAPER_MODE || "auto", dryRun = env.REAPER_DRY_RUN === "1";
  const alerts = [], report = [];
  const finish = async () => {
    log(JSON.stringify({ summary: true, at: new Date(now).toISOString(), mode, dryRun, entries: report.length, alerts: alerts.length }));
    if (alerts.length) { alerts.forEach(a => log(`ALERTE : ${a}`)); await alertIssue(alerts, { env, fetchImpl, redact }).catch(() => log("ALERTE : issue non créée")); }
    return { report, alerts: alerts.map(redact), ok: alerts.length === 0 };
  };
  const list = Array.isArray(reg?.resources) ? reg.resources : [];
  if (protError) {
    // Sans configuration protégée, aucune suppression ; on ne se tait que si rien n'est inscrit.
    if (list.length) alerts.push(`${protError} : aucune suppression possible alors que des ressources sont inscrites`);
    else log(`Registre vide ; ${protError} (aucune suppression possible).`);
    return finish();
  }
  const { entries, fatal } = validateRegistry(reg, prot);
  if (fatal.length) { alerts.push(...fatal.map(f => `registre invalide : ${f}`)); return finish(); }
  if (!entries.length) { log("Registre vide : rien à surveiller."); return finish(); }
  const needed = [...new Set(entries.map(e => e.kind))];
  const missing = needed.filter(k => !tokens[k]);
  if (missing.length) { alerts.push(`jetons manquants pour ${missing.join(", ")} alors que des ressources sont inscrites`); return finish(); }
  const live = [];
  try {
    if (needed.includes("supabase")) live.push(...await listSupabase({ token: tokens.supabase, fetchImpl, refs: entries.filter(e => e.kind === "supabase").map(e => e.id) }));
    if (needed.includes("render")) live.push(...await listRender({ token: tokens.render, fetchImpl }));
  } catch (e) { alerts.push(`inventaire impossible : ${e.message} (nouvelle tentative à la prochaine exécution)`); return finish(); }
  for (const r of live) if (String(r.name).startsWith(NAME_PREFIX) && !entries.some(e => e.kind === r.kind && (e.id ? e.id === r.id : e.name === r.name)))
    alerts.push(`ressource ${r.kind} ${shortId(r.id)} (${r.name}) non inscrite : non supprimée`);
  for (const entry of entries) {
    const d = decideEntry(entry, live, { now, finished: reg.finished, mode, prot });
    const line = { kind: entry.kind, name: entry.name, id: shortId(d.match?.id ?? entry.id), action: d.action, deadline: d.deadline };
    if (d.alert) alerts.push(d.alert);
    if (d.action === "delete") {
      if (dryRun) line.dryRun = true;
      else try { Object.assign(line, await removeAndVerify(d.match, { prot, tokens, fetchImpl, sleep })); }
      catch (e) { line.error = e.message; alerts.push(`inscription ${entry.name} : ${e.message}${d.overdue ? " — ÉCHÉANCE DÉPASSÉE" : ""} (nouvelle tentative à la prochaine exécution)`); }
    }
    report.push(line); log(JSON.stringify(line));
  }
  return finish();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run().then(r => process.exit(r.ok ? 0 : 1)).catch(() => { console.error("ÉCHEC inattendu (détail masqué)"); process.exit(1); });
}
