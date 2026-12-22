#!/bin/bash
# Installe un jeton copié dans le presse-papiers, sans jamais l'afficher ni le passer en argument.
#
#   ./install-secret.sh RENDER_API_KEY                         → secret GitHub (environnement « reaper »)
#   ./install-secret.sh SUPABASE_PAT                           → secret GitHub (environnement « reaper »)
#   ./install-secret.sh SUPABASE_SELFDESTRUCT <ref> <échéance> → auto-suppression pg_cron dans le projet <ref>
#                                                                (échéance : +45m, +14d ou date ISO UTC)
#   ./install-secret.sh RECETTE_DB_PASSWORD                    → mot de passe de la base de recette, copie locale seule
#   ./install-secret.sh RENDER_ENV SUPABASE_SECRET_KEY         → variable du service Render de recette (pas de copie locale)
#   ./install-secret.sh RENDER_ENV DATATOURISME_API_KEY        → variable du service Render de recette (pas de copie locale)
#   ./install-secret.sh RECETTE_TICK_TOKEN                     → jeton GÉNÉRÉ (pas de presse-papiers) : variable Render
#                                                                MIXTE_PASSWORD + coffre Vault de la base de recette + copie locale
#
# Les modes RENDER_ENV et RECETTE_TICK_TOKEN lisent ~/.config/sortir-recette/recette.json (sans secret :
# référence du projet, hôte de la base, identifiant du service Render) et refusent toute cible protégée.
#
# Garanties :
#   - la valeur n'apparaît dans aucun argument de processus : elle ne transite que par des fonctions
#     intégrées du shell (printf, read) et des tubes ; gh la lit sur son entrée standard ;
#   - rien n'est affiché ; le traçage du shell (set -x) est interdit ; l'historique n'est pas touché
#     (la commande tapée ne contient aucun secret) ;
#   - copie locale dans ~/.config/sortir-recette/tokens.env (droits 600, dossier 700) ;
#   - le presse-papiers est vidé à la fin, y compris en cas d'erreur.
set -euo pipefail
set +x +v
umask 077

REPO="agon-arena/sortir-recette-ttl"
ENV_NAME="reaper"
HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="$HOME/.config/sortir-recette"
STORE="$DIR/tokens.env"

NAME="${1:-}"
FORMAT=""
case "$NAME" in
  RENDER_API_KEY)        FORMAT='^rnd_[A-Za-z0-9_]{20,200}$' ;;
  SUPABASE_PAT)          FORMAT='^sbp_[A-Za-z0-9_]{20,200}$' ;;
  SUPABASE_SELFDESTRUCT) FORMAT='^sbp_[A-Za-z0-9_]{20,200}$' ;;
  RECETTE_DB_PASSWORD)   FORMAT='^[A-Za-z0-9._~+=@#%^*!-]{12,128}$' ;;
  RENDER_ENV)
    case "${2:-}" in
      SUPABASE_SECRET_KEY)  FORMAT='^(sb_secret_[A-Za-z0-9_-]{20,200}|eyJ[A-Za-z0-9_.-]+)$' ;;
      DATATOURISME_API_KEY) FORMAT='^[A-Za-z0-9_.-]{16,200}$' ;;
      *) echo "usage : $0 RENDER_ENV SUPABASE_SECRET_KEY | DATATOURISME_API_KEY" >&2; exit 2 ;;
    esac ;;
  RECETTE_TICK_TOKEN) ;;
  *) echo "usage : $0 RENDER_API_KEY | SUPABASE_PAT | SUPABASE_SELFDESTRUCT <ref> <échéance> | RECETTE_DB_PASSWORD | RENDER_ENV <VARIABLE> | RECETTE_TICK_TOKEN" >&2; exit 2 ;;
esac

trap 'pbcopy </dev/null 2>/dev/null || true; VAL=""' EXIT

if [[ "$NAME" == "RECETTE_TICK_TOKEN" ]]; then
  VAL="$(openssl rand -hex 32)"   # généré ici : ne passe jamais par le presse-papiers
else
  VAL="$(pbpaste)"
  VAL="${VAL//[$'\t\r\n ']/}"
  if [[ ! "$VAL" =~ $FORMAT || ${#VAL} -gt 2000 ]]; then
    echo "Le presse-papiers ne contient pas une valeur au format attendu pour $NAME ${2:-}. Rien n'a été installé." >&2
    exit 1
  fi
fi

mkdir -p "$DIR"; chmod 700 "$DIR"
touch "$STORE"; chmod 600 "$STORE"

store_local() { # $1 = nom de variable ; la valeur est lue dans VAL
  local tmp="$STORE.tmp.$$"
  grep -v "^$1=" "$STORE" > "$tmp" || true
  printf '%s=%s\n' "$1" "$VAL" >> "$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$STORE"
}

if [[ "$NAME" == "SUPABASE_SELFDESTRUCT" ]]; then
  REF="${2:-}"; DEADLINE="${3:-}"
  [[ -n "$REF" && -n "$DEADLINE" ]] || { echo "usage : $0 SUPABASE_SELFDESTRUCT <ref> <échéance>" >&2; exit 2; }
  printf '%s\n' "$VAL" | "$HERE/install-selfdestruct.sh" "$REF" "$DEADLINE"
  store_local "SUPABASE_SELFDESTRUCT_$REF"
  echo "Auto-suppression installée dans le projet $REF ; copie locale du jeton : $STORE (600)."
  exit 0
fi

read_conf() { # clé de recette.json, sans secret
  python3 - "$DIR/recette.json" "$DIR/protected.json" "$1" <<'PY'
import json, sys
c = json.load(open(sys.argv[1])); p = json.load(open(sys.argv[2])); k = sys.argv[3]
ref, srv = c["ref"], c["render_service_id"]
if ref in p["supabase"]["ids"] or srv in p["render"]["ids"]: sys.exit("cible protégée")
if not ref.isalpha() or len(ref) != 20 or not srv.startswith("srv-"): sys.exit("recette.json invalide")
print(c[k])
PY
}
token_from_store() { grep "^$1=" "$STORE" | head -1 | cut -d= -f2-; }
render_env_put() { # $1 = nom de variable ; valeur dans VAL ; clé Render lue dans le magasin local
  local srv key; srv="$(read_conf render_service_id)"; key="$(token_from_store RENDER_API_KEY)"
  [[ -n "$key" ]] || { echo "RENDER_API_KEY absent de $STORE" >&2; exit 1; }
  curl -sS --fail-with-body -o /dev/null -X PUT "https://api.render.com/v1/services/$srv/env-vars/$1" \
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$key") -H "Content-Type: application/json" \
    --data-binary @<(printf '%s' "$VAL" | python3 -c 'import json,sys; sys.stdout.write(json.dumps({"value": sys.stdin.read()}))')
  key=""
}

if [[ "$NAME" == "RECETTE_DB_PASSWORD" ]]; then
  store_local RECETTE_DB_PASSWORD
  echo "Mot de passe de la base de recette enregistré localement : $STORE (600)."
  exit 0
fi
if [[ "$NAME" == "RENDER_ENV" ]]; then
  render_env_put "$2"
  echo "Variable $2 installée sur le service Render de recette (aucune copie locale)."
  exit 0
fi
if [[ "$NAME" == "RECETTE_TICK_TOKEN" ]]; then
  render_env_put MIXTE_PASSWORD
  HOST="$(read_conf db_host)"; USER_DB="$(read_conf db_user)"; PORT="$(read_conf db_port)"
  PGPASSWORD="$(token_from_store RECETTE_DB_PASSWORD)" psql -h "$HOST" -p "$PORT" -U "$USER_DB" -d postgres -q -v ON_ERROR_STOP=1 >/dev/null <<SQL
delete from vault.secrets where name = 'sortir_recette_tick';
select vault.create_secret('$VAL', 'sortir_recette_tick', 'jeton du tick SORTIR de recette');
SQL
  store_local RECETTE_TICK_TOKEN
  echo "Jeton du tick généré : variable Render MIXTE_PASSWORD, coffre Vault de la recette, copie locale $STORE (600)."
  exit 0
fi

printf '%s' "$VAL" | gh secret set "$NAME" --repo "$REPO" --env "$ENV_NAME" >/dev/null
store_local "$NAME"
echo "Secret $NAME installé dans l'environnement GitHub « $ENV_NAME » ; copie locale : $STORE (600)."
