"""Utilitaires de téléchargement avec mise en cache disque pour les connecteurs d'ingestion."""

from __future__ import annotations

import time
from pathlib import Path

import httpx

DEFAULT_RAW_DIR = Path(__file__).resolve().parents[3] / "data" / "raw"
USER_AGENT = "AllBAL-MetaBookcases/0.1 (+https://github.com/MathFrenchToast/booksboxes)"
MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024  # 25 Mo max par dump distant


def download_cached(
    url: str,
    target_path: Path,
    max_age_days: int = 30,
    force: bool = False,
    timeout: float = 30.0,
    max_bytes: int = MAX_DOWNLOAD_BYTES,
) -> Path:
    """Télécharge une URL en streaming borné vers target_path si absente ou expirée."""
    target_path.parent.mkdir(parents=True, exist_ok=True)

    if not force and target_path.exists():
        age_days = (time.time() - target_path.stat().st_mtime) / 86400.0
        if age_days < max_age_days:
            return target_path

    headers = {"User-Agent": USER_AGENT}
    tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True, headers=headers) as client:
            with client.stream("GET", url) as response:
                response.raise_for_status()
                total_bytes = 0
                with tmp_path.open("wb") as fh:
                    for chunk in response.iter_bytes(chunk_size=65_536):
                        total_bytes += len(chunk)
                        if total_bytes > max_bytes:
                            raise ValueError(
                                f"Taille maximale dépassée ({max_bytes} octets) lors du téléchargement de {url}"
                            )
                        fh.write(chunk)
        tmp_path.replace(target_path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink()
        raise

    return target_path
