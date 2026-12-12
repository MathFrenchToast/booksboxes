# AllBAL — Méta-BDD et Cartographie des Boîtes à Livres en France

Je souhaite pouvoir lister toutes les Boites à Livres près de moi ou dans un périmètre donné.
Il y a de nombreuses cartes en ligne, mais elles sont toutes incomplètes ; ce projet crée donc une **méta-base de données unifiée et dédupliquée** avec une visualisation cartographique interactive, dans le strict respect d'un usage équitable (*Fair-Use*) des serveurs tiers.

![Aperçu de l'interface cartographique AllBAL](doc/assets/screenshot.png)

## Sources inventoriées et agrégées

Voici les sites inventoriés pour constituer la méta-base coopérative :
- [Base de données coopérative des boites à livres de France](https://www.boites-a-livres.fr/) *(OpenStreetMap / Wikimedia Commons)*
- [Carte interactive des boites à livres en France](https://lebouquinfrancais.fr/boites-a-livres.php)
- [Les boites à livres par département, ville - Forum OSM France](https://forum.openstreetmap.fr/t/les-boites-a-livres-par-departement-ville/20093)
- [Boîtes à Livres — Carte Communautaire France](https://boitesalivres.com/)
- [Nonmarchand.org | EspacesDeGratuite / Carte participative des boîtes à lire](https://nonmarchand.org/pmwiki/EspacesDeGratuite/RechercheCarteBo%C3%AEte%C3%80Livres)
- [Accueil - Boîte à Livres by Zonelivre](https://boite.a.livres.zonelivre.fr/)
- [Trouver une boîte à livres par ville et région | ReadTrip](https://readtrip.fr/rechercher-une-boite-a-livres/)

*(Voir l'audit technique détaillé dans [`doc/sources_analysis.md`](doc/sources_analysis.md) et les choix d'architecture dans [`doc/adr.md`](doc/adr.md)).*

---

## Lancer le projet en local

### 1. Prérequis et installation

Le projet requiert **Python 3.12+** et utilise [`uv`](https://docs.astral.sh/uv/) (ou `pip` standard).

Avec **uv** (recommandé) :
```bash
uv sync --all-extras
```

Ou avec un environnement virtuel standard (`venv` + `pip`) :
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
```

### 2. Initialiser la méta-base de données (Socle national Fair-Use)

Lors du premier lancement, initialisez la base SQLite locale (`data/allbal.db`). Cette commande récupère les dumps nationaux en **4 requêtes HTTP uniques** (~35 000 enregistrements bruts) et applique la déduplication spatiale (fusion des boîtes distantes de moins de 100 m) :

```bash
uv run python -m allbal.cli init
```

*(Optionnel)* Pour enrichir une zone géographique spécifique auprès des API paginées (`boitesalivres.com` et `zonelivre.fr`) :
```bash
uv run python -m allbal.cli sync-zone
# Ou sur des coordonnées personnalisées :
uv run python -m allbal.cli sync-zone --lat 43.6045 --lon 1.4440 --radius-km 15
```

### 3. Démarrer le serveur Web et la carte interactive

Lancez le serveur local FastAPI / Uvicorn (avec rechargement automatique `--reload` activé par défaut) :

```bash
uv run python -m allbal.cli serve
```

Ouvrez ensuite votre navigateur sur l'URL affichée dans le terminal :
👉 **[http://127.0.0.1:8000](http://127.0.0.1:8000)** (si le port `8000` est déjà occupé, le serveur bascule automatiquement sur le premier port libre supérieur, ex: `8001`).

Options disponibles pour `serve` :
- `--host 0.0.0.0` : écouter sur toutes les interfaces réseau
- `--port 8080` : changer le port de départ souhaité (`>= 8000`, défaut : `8000`)
- `--no-reload` : désactiver le rechargement automatique à chaud

---

## Autres commandes utiles

- **Afficher les statistiques de la base consolidée** :
  ```bash
  uv run python -m allbal.cli stats
  ```
- **Relancer la déduplication spatiale** (avec un rayon personnalisé en mètres, défaut `100.0`) :
  ```bash
  uv run python -m allbal.cli dedup --radius 100
  ```
- **Exécuter la suite de tests unitaires et d'intégration** :
  ```bash
  uv run pytest
  ```
- **Vérifier le formatage, le linter et la sécurité (identique à la pipeline CI GitHub Actions)** :
  ```bash
  uv run ruff check .
  uv run ruff format --check .
  uv run bandit -c pyproject.toml -r src/
  uv run pip-audit
  ```

---

## Configuration par variables d'environnement

Le point central par défaut de la carte et le chemin de la base SQLite sont configurables par variables d'environnement (sans aucune donnée personnelle codée en dur) :

| Variable | Défaut | Description |
| :--- | :--- | :--- |
| `ALLBAL_DB_PATH` | `data/allbal.db` | Chemin du fichier SQLite |
| `ALLBAL_DEFAULT_LAT` | `48.8566` | Latitude par défaut de la carte |
| `ALLBAL_DEFAULT_LON` | `2.3522` | Longitude par défaut de la carte |
| `ALLBAL_DEFAULT_LABEL` | `Paris, France` | Libellé affiché dans le champ de recherche |
| `ALLBAL_DEFAULT_RADIUS_KM` | `20.0` | Rayon de recherche initial (en km) |

---

## Déploiement sur Kubernetes / K3s (Exemple)

La base SQLite consolidée ne pesant que **~15 Mo** (~24 400 boîtes uniques + index R\*Tree), le déploiement utilise une image conteneur non-root publiée sur GHCR (`ghcr.io/mathfrenchtoast/booksboxes:latest`) et un `PersistentVolumeClaim` `ReadWriteOnce` (`local-path` de `200Mi`, stratégie `Recreate`), protégé par un `Middleware` BasicAuth Traefik et TLS Let's Encrypt (Kubernetes Gateway API + `cert-manager`).

> [!NOTE]
> Les manifestes présents dans [`k8s/`](k8s/) utilisent des valeurs d'exemple génériques (`bal.example.com`, `admin@example.com`). Pour votre cluster personnel, surchargez le domaine, l'e-mail ACME et les variables `ALLBAL_DEFAULT_*` dans un overlay Kustomize ou un dépôt GitOps privé.

### 1. Créer le namespace et les secrets requis
```bash
kubectl create namespace allbal --dry-run=client -o yaml | kubectl apply -f -

# (Si le registre conteneur est privé) Créer le secret de pull d'image
kubectl -n allbal create secret docker-registry ghcr-secret \
  --docker-server=ghcr.io \
  --docker-username=VOTRE_USER_GITHUB \
  --docker-password=VOTRE_TOKEN_READ_PACKAGES

# Générer ou mettre à jour le Secret BasicAuth (format bcrypt) lu par le Middleware Traefik
kubectl -n allbal create secret generic allbal-basic-auth-secret \
  --from-literal=users="$(htpasswd -nbB admin 'VOTRE_MOT_DE_PASSE')" \
  --dry-run=client -o yaml | kubectl apply -f -
```

### 2. Appliquer les manifestes (ou brancher un overlay privé dans Argo CD)
```bash
# Déploiement direct après adaptation de bal.example.com / admin@example.com :
kubectl apply -k k8s/
```
*(Un exemple d'`Application` Argo CD avec `ignoreDifferences` configuré pour PVC, Gateway API et `cert-manager` est fourni dans [`k8s/argocd-application.yaml`](k8s/argocd-application.yaml)).*

- **Premier démarrage automatique** : si `/app/data/allbal.db` est absent sur le PVC, [`docker-entrypoint.sh`](docker-entrypoint.sh) initialise automatiquement le socle national (`allbal.cli init`) et enrichit la zone configurée (`allbal.cli sync-zone`).
- **Mettre à jour vers la dernière image publiée sur GHCR** :
  ```bash
  kubectl -n allbal rollout restart deployment/allbal
  ```
- **Alternative (copie directe d'une base locale `data/allbal.db` vers le PVC du Pod)** :
  ```bash
  POD=$(kubectl -n allbal get pod -l app=allbal -o jsonpath='{.items[0].metadata.name}')
  kubectl -n allbal cp data/allbal.db "$POD:/app/data/allbal.db"
  kubectl -n allbal rollout restart deployment/allbal
  ```


