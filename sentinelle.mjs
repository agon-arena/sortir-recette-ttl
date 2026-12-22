// Sentinelle INDÉPENDANTE des deux mécanismes de suppression (pg_cron dans le projet, cron GitHub « reaper ») :
// aucun secret, aucune API de gestion. Elle observe de l'extérieur si chaque ressource inscrite a bien
// disparu après son échéance et ouvre une alerte (issue, donc un courriel) sinon.
//   - Supabase : <ref>.supabase.co ne se résout plus (NXDOMAIN) une fois le projet supprimé ;
//   - Render   : l'URL publique répond 404 avec « x-render-routing: no-server » une fois le service supprimé.
// Elle signale aussi un registre non vide dont le nettoyage GitHub n'a pas réussi depuis plus de 26 h.
import dns from "node:dns/promises";
import fs from "node:fs";

export const GRACE_MS = 3 * 3600e3;
export const REAPER_STALE_MS = 26 * 3600e3;
const REF = /^[a-z]{20}$/, RENDER_URL = /^https:\/\/sortir-recette-[a-z0-9-]+\.onrender\.com$/;

export async function probe(entry, { resolve = h => dns.resolve(h), fetchImpl = globalThis.fetch } = {}) {
  if (entry.kind === "supabase") {
    if (!REF.test(entry.id || "")) return { state: "inconnu", detail: "référence invalide" };
    try { await resolve(`${entry.id}.supabase.co`); return { state: "présent", detail: "nom DNS résolu" }; }
    catch (e) { return e.code === "ENOTFOUND" || e.code === "ENODATA" ? { state: "absent", detail: e.code } : { state: "inconnu", detail: e.code || "erreur DNS" }; }
  }
  if (entry.kind === "render") {
    if (!RENDER_URL.test(entry.url || "")) return { state: "inconnu", detail: "url Render absente ou invalide" };
    try {
      const r = await fetchImpl(`${entry.url}/`, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(90000) });
      if (r.status === 404 && r.headers.get("x-render-routing") === "no-server") return { state: "absent", detail: "no-server" };
      return { state: "présent", detail: `HTTP ${r.status}` };
    } catch (e) { return { state: "inconnu", detail: e.name || "erreur réseau" }; }
  }
  return { state: "inconnu", detail: "type inconnu" };
}

export function judge(entry, result, now, finishedAt) {
  const exp = Date.parse(entry.expires_at);
  const limit = Math.min(Number.isFinite(exp) ? exp : -Infinity, Number.isFinite(finishedAt) ? finishedAt : Infinity) + GRACE_MS;
  if (now < limit) return null;
  if (result.state === "absent") return null;
  return `${entry.kind} ${entry.name} : ${result.state} (${result.detail}) alors que l'échéance + 3 h est dépassée`;
}

export async function run({ registry, now = Date.now(), lastReaperSuccess = null, probeImpl = probe, log = console.log } = {}) {
  const alerts = [];
  const list = Array.isArray(registry?.resources) ? registry.resources : [];
  const finishedAt = registry?.finished ? Date.parse(registry.finished_at) : NaN;
  for (const e of list) {
    const r = await probeImpl(e);
    log(`${e.kind} ${e.name} : ${r.state} (${r.detail}) ; échéance ${e.expires_at}`);
    const a = judge(e, r, now, finishedAt); if (a) alerts.push(a);
  }
  if (list.length && (lastReaperSuccess === null || now - lastReaperSuccess > REAPER_STALE_MS))
    alerts.push(`aucun passage réussi du nettoyage GitHub depuis plus de 26 h (dernier : ${lastReaperSuccess ? new Date(lastReaperSuccess).toISOString() : "aucun"})`);
  return alerts;
}

async function gh(path, opt = {}) {
  const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, { ...opt,
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "content-type": "application/json" } });
  if (!r.ok) throw Error(`GitHub ${path} : HTTP ${r.status}`);
  return r.json();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const registry = JSON.parse(fs.readFileSync(new URL("./targets.json", import.meta.url)));
  const runs = await gh(`/actions/workflows/reaper.yml/runs?status=success&per_page=1`);
  const last = runs.workflow_runs?.[0]?.updated_at ? Date.parse(runs.workflow_runs[0].updated_at) : null;
  const alerts = await run({ registry, lastReaperSuccess: last });
  if (!alerts.length) { console.log("Sentinelle : rien à signaler."); process.exit(0); }
  const title = "SENTINELLE : ressource de recette non supprimée";
  const open = await gh(`/issues?state=open&labels=sentinelle&per_page=10`);
  const body = `${alerts.map(a => `- ${a}`).join("\n")}\n\nSupprimer à la main dans le tableau de bord concerné si nécessaire (la facturation continue tant que la ressource existe).`;
  if (open.some(i => i.title === title)) await gh(`/issues/${open.find(i => i.title === title).number}/comments`, { method: "POST", body: JSON.stringify({ body }) });
  else await gh(`/issues`, { method: "POST", body: JSON.stringify({ title, body, labels: ["sentinelle"] }) });
  console.log(`Sentinelle : ${alerts.length} alerte(s) publiée(s).`);
  process.exit(1);
}
