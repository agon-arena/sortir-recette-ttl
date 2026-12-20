#!/bin/bash
# Enregistre un jeton copié dans le presse-papiers, SANS jamais l'afficher :
#   - dans ~/.config/sortir-recette/tokens.env (droits 600) ;
#   - comme secret GitHub Actions du dépôt agon-arena/sortir-recette-ttl ;
# puis vide le presse-papiers.
# Usage : copier le jeton, puis lancer
#   ./install-secret.sh RENDER_API_KEY
#   ./install-secret.sh SUPABASE_PAT <ref_du_projet_de_recette>   [échéance ISO]  (installe aussi l'auto-suppression de secours)
set -euo pipefail
NAME="${1:-}"; REF="${2:-}"; DEADLINE="${3:-}"
case "$NAME" in SUPABASE_PAT|RENDER_API_KEY) ;; *) echo "Usage : $0 SUPABASE_PAT|RENDER_API_KEY" >&2; exit 2;; esac
VALUE="$(pbpaste | tr -d '\r\n')"
[ -n "$VALUE" ] || { echo "Presse-papiers vide : copie d'abord le jeton." >&2; exit 1; }
case "$NAME:$VALUE" in
  SUPABASE_PAT:sbp_*) ;;
  RENDER_API_KEY:rnd_*) ;;
  *) echo "Le contenu du presse-papiers n'a pas la forme attendue pour $NAME (rien n'a été enregistré)." >&2; exit 1;;
esac
DIR="$HOME/.config/sortir-recette"; FILE="$DIR/tokens.env"
umask 077; mkdir -p "$DIR"; chmod 700 "$DIR"; touch "$FILE"; chmod 600 "$FILE"
TMP="$(mktemp "$DIR/.tokens.XXXXXX")"
grep -v "^$NAME=" "$FILE" > "$TMP" || true
printf '%s=%s\n' "$NAME" "$VALUE" >> "$TMP"
mv "$TMP" "$FILE"; chmod 600 "$FILE"
printf '%s' "$VALUE" | gh secret set "$NAME" -R agon-arena/sortir-recette-ttl
if [ "$NAME" = SUPABASE_PAT ] && [ -n "$REF" ]; then
  SORTIR_TOKEN="$VALUE" "$(dirname "$0")/install-selfdestruct.sh" "$REF" "$DEADLINE"
fi
unset VALUE
pbcopy < /dev/null
echo "$NAME enregistré (fichier local 600 + secret GitHub). Presse-papiers vidé."
