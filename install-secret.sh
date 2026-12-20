#!/bin/bash
# Installe un jeton copié dans le presse-papiers, sans jamais l'afficher ni le passer en argument.
#
#   ./install-secret.sh RENDER_API_KEY                         → secret GitHub (environnement « reaper »)
#   ./install-secret.sh SUPABASE_PAT                           → secret GitHub (environnement « reaper »)
#   ./install-secret.sh SUPABASE_SELFDESTRUCT <ref> <échéance> → auto-suppression pg_cron dans le projet <ref>
#                                                                (échéance : +45m, +14d ou date ISO UTC)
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
case "$NAME" in
  RENDER_API_KEY)        PREFIX="rnd_" ;;
  SUPABASE_PAT)          PREFIX="sbp_" ;;
  SUPABASE_SELFDESTRUCT) PREFIX="sbp_" ;;
  *) echo "usage : $0 RENDER_API_KEY | SUPABASE_PAT | SUPABASE_SELFDESTRUCT <ref> <échéance>" >&2; exit 2 ;;
esac

trap 'pbcopy </dev/null 2>/dev/null || true; VAL=""' EXIT

VAL="$(pbpaste)"
VAL="${VAL//[$'\t\r\n ']/}"
if [[ ! "$VAL" =~ ^${PREFIX}[A-Za-z0-9_]{20,200}$ ]]; then
  echo "Le presse-papiers ne contient pas un jeton au format attendu (préfixe ${PREFIX}). Rien n'a été installé." >&2
  exit 1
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

printf '%s' "$VAL" | gh secret set "$NAME" --repo "$REPO" --env "$ENV_NAME" >/dev/null
store_local "$NAME"
echo "Secret $NAME installé dans l'environnement GitHub « $ENV_NAME » ; copie locale : $STORE (600)."
