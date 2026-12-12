"""Application API FastAPI pour AllBAL."""

from __future__ import annotations

import ipaddress
import logging
import os
import socket
import threading
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx
from bs4 import BeautifulSoup
from fastapi import FastAPI, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from allbal.config import DEFAULT_LABEL, DEFAULT_LAT, DEFAULT_LON, DEFAULT_RADIUS_KM
from allbal.db import (
    DEFAULT_DB_PATH,
    bbox_from_radius,
    get_connection,
    get_stats,
    init_db,
    is_zone_cached,
    search_within_bbox,
    search_within_radius,
)
from allbal.deduplicate import run_deduplication
from allbal.ingest.boitesalivres_com import sync_geographic_zone

logger = logging.getLogger(__name__)

STATIC_DIR = Path(__file__).resolve().parent / "static"

ALLOWED_SCRAPE_HOSTS = {
    "www.boites-a-livres.fr",
    "boites-a-livres.fr",
}

ALLOWED_PHOTO_HOSTS = {
    "www.boites-a-livres.fr",
    "boites-a-livres.fr",
    "upload.wikimedia.org",
    "commons.wikimedia.org",
    "boitesalivres.com",
    "www.boitesalivres.com",
    "boite.a.livres.zonelivre.fr",
}

MAX_PHOTO_HTML_BYTES = 1_048_576  # 1 Mo max pour le scraping HTML og:image
MAX_SCRAPE_REDIRECTS = 2

# Emprises autorisées pour la synchronisation distante (France métropolitaine + Corse + DROM)
FRANCE_BOUNDING_BOXES: tuple[tuple[float, float, float, float], ...] = (
    (41.0, 51.5, -5.5, 10.0),  # France métropolitaine + Corse
    (15.7, 16.6, -61.9, -60.9),  # Guadeloupe
    (14.3, 14.95, -61.3, -60.75),  # Martinique
    (2.0, 5.9, -54.7, -51.5),  # Guyane
    (-21.5, -20.8, 55.15, 55.9),  # La Réunion
    (-13.1, -12.6, 44.95, 45.35),  # Mayotte
)

_SYNC_LOCK = threading.Lock()
_SYNC_TIMESTAMPS: deque[float] = deque(maxlen=20)
_SYNC_MAX_PER_MINUTE = 10


class SyncZoneRequest(BaseModel):
    """Payload de synchronisation d'une zone géographique à la demande."""

    lat: float = Field(..., ge=-90.0, le=90.0)
    lon: float = Field(..., ge=-180.0, le=180.0)
    radius_km: float = Field(DEFAULT_RADIUS_KM, ge=0.5, le=50.0)


def is_within_france_territory(lat: float, lon: float) -> bool:
    """Vérifie que les coordonnées appartiennent à l'emprise France métropolitaine ou DROM."""
    return any(
        min_lat <= lat <= max_lat and min_lon <= lon <= max_lon
        for min_lat, max_lat, min_lon, max_lon in FRANCE_BOUNDING_BOXES
    )


def is_safe_http_url(url: str) -> bool:
    """Vérifie qu'une URL utilise un schéma HTTP(S) valide et possède un hôte."""
    try:
        parsed = urlparse(url)
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except ValueError:
        return False


def is_allowed_scrape_url(url: str) -> bool:
    """Vérifie que l'URL à requêter côté serveur appartient aux domaines autorisés (anti-SSRF)."""
    try:
        parsed = urlparse(url)
        return parsed.scheme in ("http", "https") and parsed.hostname in ALLOWED_SCRAPE_HOSTS
    except ValueError:
        return False


def is_allowed_photo_url(url: str) -> bool:
    """Vérifie qu'une URL d'image extraite (og:image) utilise HTTPS sur un domaine autorisé."""
    try:
        parsed = urlparse(url)
        return parsed.scheme == "https" and parsed.hostname in ALLOWED_PHOTO_HOSTS
    except ValueError:
        return False


def is_public_hostname(hostname: str) -> bool:
    """Résout le nom d'hôte et rejette toute IP privée, loopback, link-local ou non globale."""
    try:
        addr_infos = socket.getaddrinfo(hostname, None)
    except OSError:
        return False

    if not addr_infos:
        return False

    for info in addr_infos:
        raw_ip = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(raw_ip)
        except ValueError:
            return False
        if (
            not ip_obj.is_global
            or ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
        ):
            return False
    return True


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Initialise la structure de base au démarrage
    conn = get_connection(DEFAULT_DB_PATH)
    init_db(conn)
    conn.close()
    yield


app = FastAPI(
    title="AllBAL API",
    description="Méta-API de recherche et cartographie des Boîtes à Livres en France",
    version="0.1.0",
    lifespan=lifespan,
)

_cors_origins = [
    origin.strip()
    for origin in os.environ.get("ALLBAL_CORS_ORIGINS", "").split(",")
    if origin.strip()
]
if _cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "HEAD", "OPTIONS"],
        allow_headers=["Accept", "Content-Type"],
    )


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    """Ajoute les en-têtes de sécurité HTTP (défense en profondeur)."""
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault(
        "Permissions-Policy", "geolocation=(self), camera=(), microphone=()"
    )
    response.headers.setdefault(
        "Content-Security-Policy",
        "default-src 'self'; "
        "script-src 'self' https://unpkg.com; "
        "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com; "
        "font-src 'self' https://fonts.gstatic.com; "
        "img-src 'self' data: https:; "
        "connect-src 'self' https://api-adresse.data.gouv.fr; "
        "frame-ancestors 'none'; "
        "base-uri 'self'",
    )
    return response


@app.get("/api/config")
def get_public_config() -> dict[str, Any]:
    """Retourne les paramètres par défaut d'initialisation de la carte."""
    return {
        "default_lat": DEFAULT_LAT,
        "default_lon": DEFAULT_LON,
        "default_label": DEFAULT_LABEL,
        "default_radius_km": DEFAULT_RADIUS_KM,
    }


@app.post("/api/sync-zone")
def sync_zone_endpoint(payload: SyncZoneRequest) -> dict[str, Any]:
    """Synchronise à la demande les sources distantes sur une zone France/DROM (sérialisé + rate-limité)."""
    if not is_within_france_territory(payload.lat, payload.lon):
        return {
            "synced": False,
            "zone_cached": False,
            "skipped_reason": "out_of_coverage",
        }

    with _SYNC_LOCK:
        conn = get_connection(DEFAULT_DB_PATH)
        try:
            min_lat, max_lat, min_lon, max_lon = bbox_from_radius(
                payload.lat, payload.lon, max(payload.radius_km, 10.0)
            )
            # Double-checked locking : ne rien requêter si déjà synchronisé
            if is_zone_cached(conn, "boitesalivres_com", min_lat, max_lat, min_lon, max_lon):
                return {"synced": False, "zone_cached": True}

            now = time.monotonic()
            while _SYNC_TIMESTAMPS and now - _SYNC_TIMESTAMPS[0] > 60.0:
                _SYNC_TIMESTAMPS.popleft()
            if len(_SYNC_TIMESTAMPS) >= _SYNC_MAX_PER_MINUTE:
                return JSONResponse(
                    status_code=429,
                    content={"detail": "Trop de synchronisations distantes, réessayez plus tard."},
                )

            _SYNC_TIMESTAMPS.append(now)
            sync_res = sync_geographic_zone(
                conn, payload.lat, payload.lon, radius_km=payload.radius_km
            )
            if sync_res["boitesalivres_fetched"] > 0 or sync_res["zonelivre_enriched"] > 0:
                run_deduplication(conn)

            return {
                "synced": True,
                "zone_cached": False,
                "boitesalivres_fetched": sync_res["boitesalivres_fetched"],
                "zonelivre_enriched": sync_res["zonelivre_enriched"],
            }
        finally:
            conn.close()


@app.get("/api/bookcases")
def get_bookcases_near(
    lat: float = Query(
        DEFAULT_LAT,
        ge=-90.0,
        le=90.0,
        description="Latitude du centre de recherche (configurable via ALLBAL_DEFAULT_LAT)",
    ),
    lon: float = Query(
        DEFAULT_LON,
        ge=-180.0,
        le=180.0,
        description="Longitude du centre de recherche (configurable via ALLBAL_DEFAULT_LON)",
    ),
    radius_km: float = Query(
        DEFAULT_RADIUS_KM, ge=0.1, le=100.0, description="Rayon en kilomètres"
    ),
    sources: str | None = Query(None, description="Filtre par sources séparées par une virgule"),
    has_photo: bool | None = Query(None, description="Filtrer uniquement les boîtes avec photo"),
    limit: int = Query(500, ge=1, le=2000),
) -> dict[str, Any]:
    """Recherche en lecture seule les boîtes à livres dans un périmètre donné autour d'un point GPS."""
    conn = get_connection(DEFAULT_DB_PATH)
    try:
        min_lat, max_lat, min_lon, max_lon = bbox_from_radius(lat, lon, max(radius_km, 10.0))
        cached = is_zone_cached(conn, "boitesalivres_com", min_lat, max_lat, min_lon, max_lon)

        sources_list = [s.strip() for s in sources.split(",") if s.strip()] if sources else None
        items = search_within_radius(
            conn,
            lat=lat,
            lon=lon,
            radius_km=radius_km,
            sources=sources_list,
            has_photo=has_photo,
            limit=limit,
        )

        return {
            "count": len(items),
            "center": {"lat": lat, "lon": lon},
            "radius_km": radius_km,
            "zone_cached": cached,
            "items": items,
        }
    finally:
        conn.close()


@app.get("/api/bookcases/bbox")
def get_bookcases_bbox(
    south: float = Query(..., ge=-90.0, le=90.0, description="Latitude sud"),
    west: float = Query(..., ge=-180.0, le=180.0, description="Longitude ouest"),
    north: float = Query(..., ge=-90.0, le=90.0, description="Latitude nord"),
    east: float = Query(..., ge=-180.0, le=180.0, description="Longitude est"),
    limit: int = Query(2000, ge=1, le=5000),
) -> dict[str, Any]:
    """Retourne les boîtes à livres situées dans un rectangle de carte (BBox)."""
    conn = get_connection(DEFAULT_DB_PATH)
    try:
        items = search_within_bbox(
            conn, south=south, west=west, north=north, east=east, limit=limit
        )
        return {
            "count": len(items),
            "bbox": {"south": south, "west": west, "north": north, "east": east},
            "items": items,
        }
    finally:
        conn.close()


@app.get("/api/stats")
def get_database_stats() -> dict[str, Any]:
    """Retourne les statistiques de la méta-base (nombres de boîtes uniques, par source, etc.)."""
    conn = get_connection(DEFAULT_DB_PATH)
    try:
        return get_stats(conn)
    finally:
        conn.close()


@app.get("/api/export.geojson")
def export_geojson(
    lat: float | None = Query(None, ge=-90.0, le=90.0),
    lon: float | None = Query(None, ge=-180.0, le=180.0),
    radius_km: float = Query(25.0, ge=0.5, le=100.0),
) -> JSONResponse:
    """Exporte les boîtes à livres (d'un périmètre ou du catalogue) au format GeoJSON standard."""
    conn = get_connection(DEFAULT_DB_PATH)
    try:
        if lat is not None and lon is not None:
            items = search_within_radius(conn, lat=lat, lon=lon, radius_km=radius_km, limit=2000)
        else:
            items = search_within_bbox(
                conn, south=-90.0, west=-180.0, north=90.0, east=180.0, limit=5000
            )

        features = []
        for item in items:
            features.append(
                {
                    "type": "Feature",
                    "geometry": {
                        "type": "Point",
                        "coordinates": [item["lon"], item["lat"]],
                    },
                    "properties": {
                        "id": item["id"],
                        "title": item["title"],
                        "address": item["address"],
                        "postcode": item["postcode"],
                        "city": item["city"],
                        "description": item["description"],
                        "photo_url": item["photo_url"],
                        "status": item["status"],
                        "source_count": item["source_count"],
                        "sources_list": item["sources_list"],
                        "distance_m": item.get("distance_m"),
                    },
                }
            )

        geojson = {
            "type": "FeatureCollection",
            "features": features,
        }
        return JSONResponse(
            content=geojson,
            media_type="application/geo+json",
            headers={"Content-Disposition": "attachment; filename=boites-a-livres.geojson"},
        )
    finally:
        conn.close()


@app.get("/api/photo/{bookcase_id}")
def get_bookcase_photo(bookcase_id: int):
    """Résout et redirige vers la photo JPEG directe d'une boîte à livres avec cache persistant en SQLite."""
    conn = get_connection(DEFAULT_DB_PATH)
    try:
        row = conn.execute(
            "SELECT id, photo_url FROM bookcases WHERE id = ?;", (bookcase_id,)
        ).fetchone()
        if not row or not row["photo_url"]:
            return Response(status_code=404)

        photo_url = row["photo_url"]
        if not is_safe_http_url(photo_url):
            return Response(status_code=404)

        # Si l'URL pointe déjà directement vers une image (ex: zonelivre ou déjà résolue)
        if (
            any(photo_url.lower().endswith(ext) for ext in (".jpg", ".jpeg", ".png", ".webp"))
            or "/image/" in photo_url
            or "/wp-content/" in photo_url
        ):
            return RedirectResponse(url=photo_url, status_code=307)

        # Si l'URL pointe vers une fiche HTML autorisée (ex: boites-a-livres.fr/s/{id})
        if not is_allowed_scrape_url(photo_url):
            return Response(status_code=404)

        try:
            current_url = photo_url
            html_body: str | None = None

            with httpx.Client(
                timeout=5.0,
                follow_redirects=False,
                headers={
                    "User-Agent": "AllBAL/0.1 (+https://github.com/MathFrenchToast/booksboxes)"
                },
            ) as client:
                for _ in range(MAX_SCRAPE_REDIRECTS + 1):
                    parsed_cur = urlparse(current_url)
                    if not is_allowed_scrape_url(current_url) or not parsed_cur.hostname:
                        return Response(status_code=404)
                    if not is_public_hostname(parsed_cur.hostname):
                        logger.warning(
                            "Requête sortante bloquée vers un hôte non public: %s",
                            parsed_cur.hostname,
                        )
                        return Response(status_code=404)

                    with client.stream("GET", current_url) as resp:
                        if resp.status_code in (301, 302, 303, 307, 308):
                            location = resp.headers.get("location")
                            if not location:
                                return Response(status_code=404)
                            current_url = urljoin(current_url, location)
                            continue

                        if resp.status_code != 200:
                            return Response(status_code=404)

                        content_type = resp.headers.get("content-type", "").lower()
                        if "text/html" not in content_type:
                            return Response(status_code=404)

                        chunks: list[bytes] = []
                        total_bytes = 0
                        for chunk in resp.iter_bytes(chunk_size=16_384):
                            total_bytes += len(chunk)
                            if total_bytes > MAX_PHOTO_HTML_BYTES:
                                logger.warning(
                                    "Réponse HTML trop volumineuse (> %d octets) pour la boîte %s",
                                    MAX_PHOTO_HTML_BYTES,
                                    bookcase_id,
                                )
                                return Response(status_code=404)
                            chunks.append(chunk)
                        html_body = b"".join(chunks).decode("utf-8", errors="replace")
                        break

            if html_body:
                soup = BeautifulSoup(html_body, "html.parser")
                meta_og = soup.find("meta", property="og:image")
                if meta_og and meta_og.get("content"):
                    direct_url = str(meta_og["content"]).strip()
                    if is_allowed_photo_url(direct_url):
                        # Mettre à jour en cache local SQLite
                        with conn:
                            conn.execute(
                                "UPDATE bookcases SET photo_url = ? WHERE id = ?;",
                                (direct_url, bookcase_id),
                            )
                        return RedirectResponse(url=direct_url, status_code=307)
        except httpx.HTTPError as exc:
            logger.debug("Impossible de résoudre la photo pour la boîte %s: %s", bookcase_id, exc)

        return Response(status_code=404)
    finally:
        conn.close()


# Monter les fichiers statiques HTML/JS/CSS pour l'interface cartographique
STATIC_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
