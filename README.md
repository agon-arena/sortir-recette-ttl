# sortir-recette-ttl (temporaire)

Suppression automatique des ressources TEMPORAIRES de recette SORTIR (préfixe `sortir-recette-`).

- Cron horaire GitHub Actions (runner standard `ubuntu-latest`), indépendant de tout poste local.
- Seules les ressources inscrites dans `targets.json` peuvent être supprimées ; échéance obligatoire
  (≤ inscription + 14 j), plafonnée aussi à création lue dans l'API + 14 j.
- Les ressources à protéger ne figurent pas dans ce dépôt : secret `REAPER_PROTECTED`.
  Sans ce secret valide, aucune suppression n'est possible.
- Secours indépendant de GitHub pour Supabase : tâche `pg_cron` d'auto-suppression installée dans
  le projet de recette lui-même (`install-selfdestruct.sh`).
- Alertes : issue « ALERTE nettoyage recette SORTIR » + échec du job (courriel GitHub).

Ce dépôt n'accepte pas de contributions : aucun workflow n'est déclenché par une PR, une issue ou un fork.
