#!/bin/bash
# Installe, DANS le projet Supabase de recette <ref>, une tâche pg_cron qui supprime ce même projet
# à l'échéance via l'API de gestion, sans dépendre de GitHub ni du Mac.
#
#   printf '%s\n' "$JETON" | ./install-selfdestruct.sh <ref> <+45m | +14d | 2027-01-03T12:00:00Z>
#   (normalement appelé par install-secret.sh SUPABASE_SELFDESTRUCT ; le jeton arrive sur l'entrée standard)
#
# Le jeton doit être limité au SEUL projet <ref> (Paramètres du projet : lecture et écriture,
# Base de données : lecture et écriture) : s'il fuyait depuis la base, il ne pourrait agir que sur elle.
#
# Ne fait apparaître le jeton ni en argument de processus (curl lit l'en-tête et le corps par
# descripteurs /dev/fd), ni dans la commande planifiée (lue dans Vault à l'exécution), ni à l'écran.
# Refuse si la journalisation des instructions pourrait capturer le jeton (log_statement=all, pgaudit).
set -euo pipefail
set +x +v
umask 077

REF="${1:-}"; DEADLINE_IN="${2:-}"
PROT="$HOME/.config/sortir-recette/protected.json"
PREFIX="sortir-recette-"
API="https://api.supabase.com"
SECRET_NAME="sortir_recette_autodestruction"
JOB_NAME="sortir-recette-autodestruction"

die() { echo "REFUS : $*" >&2; exit 1; }

[[ "$REF" =~ ^[a-z]{20}$ ]] || die "référence de projet invalide"
[[ -n "$DEADLINE_IN" ]] || die "échéance manquante"
[[ -f "$PROT" ]] || die "configuration protégée locale absente ($PROT) : aucune installation"

IFS= read -r TOKEN || true
[[ "$TOKEN" =~ ^sbp_[A-Za-z0-9_]{20,200}$ ]] || die "jeton absent ou mal formé sur l'entrée standard"
trap 'TOKEN=""' EXIT

auth() { printf 'header = "Authorization: Bearer %s"\n' "$TOKEN"; }

# Requête sans secret dans le corps.
api() { # méthode chemin [corps JSON]
  if [[ $# -ge 3 ]]; then
    curl -sS --fail-with-body -X "$1" "$API$2" -K <(auth) -H "Content-Type: application/json" --data-binary @<(printf '%s' "$3")
  else
    curl -sS --fail-with-body -X "$1" "$API$2" -K <(auth)
  fi
}
sql() { # requête SQL sans secret
  local body; body="$(python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "$1")"
  api POST "/v1/projects/$REF/database/query" "$body"
}

# 1. Le projet doit être une ressource de recette, jamais une ressource protégée.
python3 - "$PROT" "$REF" <<'PY' || die "projet protégé ou configuration protégée invalide"
import json, sys
p = json.load(open(sys.argv[1])); ref = sys.argv[2]
assert p.get("version") == 1
assert ref not in p["supabase"]["ids"]
PY
INFO="$(api GET "/v1/projects/$REF")" || die "projet introuvable ou jeton sans accès en lecture"
DEADLINE="$(INFO_JSON="$INFO" python3 - "$PROT" "$PREFIX" "$DEADLINE_IN" <<'PY'
import json, sys, os, datetime as dt, re
info = json.loads(os.environ["INFO_JSON"])
p = json.load(open(sys.argv[1])); prefix = sys.argv[2]; arg = sys.argv[3]
name = (info.get("name") or "").lower()
if not name.startswith(prefix) or name in [n.lower() for n in p["supabase"]["names"]]:
    sys.exit("nom hors préfixe ou protégé")
if info.get("organization_id") not in p["supabase"]["allowed_orgs"]:
    sys.exit("organisation non autorisée")
created = dt.datetime.fromisoformat(re.sub(r"\.\d+", "", info["created_at"]).replace("Z", "+00:00"))
if created.tzinfo is None: created = created.replace(tzinfo=dt.timezone.utc)
now = dt.datetime.now(dt.timezone.utc)
m = re.fullmatch(r"\+(\d+)([mhd])", arg)
if m:
    n, u = int(m[1]), m[2]
    d = now + {"m": dt.timedelta(minutes=n), "h": dt.timedelta(hours=n), "d": dt.timedelta(days=n)}[u]
else:
    d = dt.datetime.fromisoformat(arg.replace("Z", "+00:00"))
if d <= now + dt.timedelta(minutes=5): sys.exit("échéance trop proche ou passée")
if d > created + dt.timedelta(days=15): sys.exit("échéance au-delà de création + 15 jours")
print(d.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
PY
)" || die "contrôle du projet ou de l'échéance refusé"
echo "Projet de recette vérifié ; échéance d'auto-suppression : $DEADLINE"

# 2. Aucune journalisation susceptible de capturer le jeton.
LOGCHK="$(sql "select current_setting('log_statement') as ls, exists(select 1 from pg_extension where extname='pgaudit') as pgaudit")"
printf '%s' "$LOGCHK" | python3 -c '
import json,sys
r = json.load(sys.stdin)[0]
if r["ls"] in ("all", "mod") or r["pgaudit"]: sys.exit(1)
' || die "journalisation des instructions active (log_statement=all/mod ou pgaudit) : jeton non déposé"

# 3. Extensions.
sql "create extension if not exists pg_net with schema extensions; create extension if not exists pg_cron with schema pg_catalog;" >/dev/null
sql "select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'net' and p.proname = 'http_delete'" | grep -q 1 || die "net.http_delete indisponible"

# 4. Dépôt du jeton dans Vault (seule requête qui le contient ; corps transmis par /dev/fd).
sql "delete from vault.secrets where name = '$SECRET_NAME'" >/dev/null
api POST "/v1/projects/$REF/database/query" "$(printf '{"query":"select vault.create_secret('"'"'%s'"'"', '"'"'%s'"'"', '"'"'suppression du projet de recette a echeance'"'"')"}' "$TOKEN" "$SECRET_NAME")" >/dev/null

# 5. Tâche planifiée : la commande ne contient pas le jeton, elle le lit dans Vault à l'exécution.
CMD="select net.http_delete(url := '$API/v1/projects/$REF', headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = '$SECRET_NAME'))) where now() >= '$DEADLINE'::timestamptz"
sql "select cron.unschedule(jobid) from cron.job where jobname = '$JOB_NAME'" >/dev/null
sql "select cron.schedule('$JOB_NAME', '*/5 * * * *', \$cmd\$$CMD\$cmd\$)" >/dev/null

# 6. Vérifications : tâche présente, jeton absent des tables système consultables et des statistiques.
VERIF="$(sql "select
  (select count(*) from cron.job where jobname = '$JOB_NAME' and active) as job,
  (select count(*) from cron.job where command ~ ('sb' || 'p_[A-Za-z0-9]{20}')) as job_fuite,
  (select count(*) from vault.secrets where name = '$SECRET_NAME') as coffre,
  (select count(*) from pg_stat_activity where query ~ ('sb' || 'p_[A-Za-z0-9]{20}')) as activite_fuite,
  coalesce((select count(*) from pg_extension where extname = 'pg_stat_statements'), 0) as pss")"
printf '%s' "$VERIF" | python3 -c '
import json,sys
r = json.load(sys.stdin)[0]
ok = r["job"] == 1 and r["job_fuite"] == 0 and r["coffre"] == 1 and r["activite_fuite"] == 0
print("Vérification : tâche active=%s, jeton dans cron.job=%s, secret Vault=%s, jeton dans pg_stat_activity=%s" % (r["job"], r["job_fuite"], r["coffre"], r["activite_fuite"]))
sys.exit(0 if ok else 1)
' || die "vérification de l'installation échouée"
if printf '%s' "$VERIF" | grep -q '"pss":1'; then
  PSS="$(sql "select count(*) as n from pg_stat_statements where query ~ ('sb' || 'p_[A-Za-z0-9]{20}')" || echo '[{"n":"inconnu"}]')"
  echo "pg_stat_statements (requêtes normalisées) contenant un jeton : $(printf '%s' "$PSS" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["n"])')"
fi
echo "Auto-suppression installée : tâche $JOB_NAME toutes les 5 min, suppression du projet dès $DEADLINE."
