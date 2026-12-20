#!/bin/bash
# SECOURS indépendant de GitHub : installe dans un projet Supabase de recette une tâche pg_cron
# qui supprime CE projet (Management API, DELETE /v1/projects/{ref}) une fois l'échéance passée.
#
# Usage (à lancer par le propriétaire, jeton copié dans le presse-papiers, jamais affiché) :
#   ./install-selfdestruct.sh <ref_du_projet_de_recette> [échéance ISO, défaut : création + 14 j 12 h]
#
# Le jeton doit être LIMITÉ À CE SEUL PROJET (Paramètres du projet : lecture et écriture ;
# Base de données : lecture et écriture). Il est stocké dans le Vault du projet de recette, qui
# disparaît avec lui. Garde-fous : refus si le projet figure dans la liste protégée locale, si son
# nom ne commence pas par sortir-recette-, ou si l'échéance dépasse création + 15 j.
set -euo pipefail
REF="${1:-}"; DEADLINE="${2:-}"
[[ "$REF" =~ ^[a-z]{20}$ ]] || { echo "Identifiant de projet invalide." >&2; exit 2; }
PROTECTED="$HOME/.config/sortir-recette/protected.json"
[ -f "$PROTECTED" ] || { echo "Liste protégée locale absente ($PROTECTED) : refus." >&2; exit 1; }
if python3 -c "import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if sys.argv[2] in d['supabase']['ids'] else 1)" "$PROTECTED" "$REF"; then
  echo "REFUS : ce projet est un projet de PRODUCTION." >&2; exit 1; fi
TOKEN="${SORTIR_TOKEN:-$(pbpaste | tr -d '\r\n')}"
[[ "$TOKEN" == sbp_* ]] || { echo "Le presse-papiers ne contient pas un jeton Supabase." >&2; exit 1; }
export TOKEN REF DEADLINE
python3 - <<'PY'
import json, os, sys, urllib.request, urllib.error
from datetime import datetime, timedelta, timezone
tok, ref, dl = os.environ["TOKEN"], os.environ["REF"], os.environ.get("DEADLINE", "")
def api(method, path, body=None):
    req = urllib.request.Request(f"https://api.supabase.com/v1{path}", method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "sortir-recette-ttl"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e: return e.code, None
st, p = api("GET", f"/projects/{ref}")
if st != 200: sys.exit(f"Lecture du projet impossible (HTTP {st}).")
if not str(p.get("name", "")).startswith("sortir-recette-"): sys.exit("REFUS : nom de projet hors préfixe sortir-recette-.")
created = datetime.fromisoformat(p["created_at"].replace("Z", "+00:00"))
import re
m = re.fullmatch(r"\+(\d+)m", dl or "")
deadline = (datetime.now(timezone.utc) + timedelta(minutes=int(m.group(1)))) if m else (datetime.fromisoformat(dl.replace("Z", "+00:00")) if dl else created + timedelta(days=14, hours=12))
if deadline > created + timedelta(days=15) or deadline <= datetime.now(timezone.utc): sys.exit("REFUS : échéance hors de ]maintenant ; création + 15 j].")
d = deadline.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
q = lambda s: "'" + s.replace("'", "''") + "'"
sql = f"""
create extension if not exists pg_net;
create extension if not exists pg_cron;
do $$ begin
  perform vault.create_secret({q(tok)}, 'sortir_recette_autodestruction', 'Jeton limité à ce projet, pour son auto-suppression');
exception when unique_violation then
  perform vault.update_secret((select id from vault.secrets where name = 'sortir_recette_autodestruction'), {q(tok)});
end $$;
select cron.unschedule(jobid) from cron.job where jobname = 'sortir-recette-autodestruction';
select cron.schedule('sortir-recette-autodestruction', '*/20 * * * *', $job$
  select net.http_delete(
    url := 'https://api.supabase.com/v1/projects/{ref}',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sortir_recette_autodestruction'))
  ) where now() >= timestamptz '{d}';
$job$);
"""
st, _ = api("POST", f"/projects/{ref}/database/query", {"query": sql})
if st not in (200, 201): sys.exit(f"Installation impossible (HTTP {st}).")
st, rows = api("POST", f"/projects/{ref}/database/query", {"query": "select jobname, schedule, active from cron.job where jobname = 'sortir-recette-autodestruction'"})
if st not in (200, 201) or not rows: sys.exit("Vérification impossible : tâche introuvable.")
print(f"Auto-suppression installée : projet {ref[:6]}…, échéance {d}, tâche {rows[0]['schedule']} active={rows[0]['active']}.")
PY
unset TOKEN
pbcopy < /dev/null
echo "Presse-papiers vidé."
