"""Configuration centrale d'AllBAL pilotée par variables d'environnement."""

from __future__ import annotations

import os


def _get_float_env(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return float(raw)
    except ValueError:
        return default


DEFAULT_LAT: float = _get_float_env("ALLBAL_DEFAULT_LAT", 48.8566)
DEFAULT_LON: float = _get_float_env("ALLBAL_DEFAULT_LON", 2.3522)
DEFAULT_LABEL: str = os.environ.get("ALLBAL_DEFAULT_LABEL", "Paris, France")
DEFAULT_RADIUS_KM: float = _get_float_env("ALLBAL_DEFAULT_RADIUS_KM", 20.0)
