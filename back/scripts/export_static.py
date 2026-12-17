"""Exporta todas las respuestas de la API a back/data/processed/*.json (fallback estático).

Uso (desde back/):  .venv/Scripts/python scripts/export_static.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import analytics as A  # noqa: E402
from app import config  # noqa: E402


def main() -> None:
    out = config.PROCESSED_DIR
    out.mkdir(parents=True, exist_ok=True)
    ds = A.get_dataset()
    files = {
        "health.json": {"status": "ok", "points": int(len(ds.df))},
        "summary.json": A.summary(ds),
        "series_5m.json": A.series(ds, resolution="5m", baseline=True),
        "series_1m.json": A.series(ds, resolution="1m", baseline=True),
        "series_1h.json": A.series(ds, resolution="1h", baseline=True),
        "series_10s.json": A.series(ds, resolution="10s", baseline=False),
        "daily.json": A.daily(ds),
        "heatmap_mean.json": A.heatmap(ds, "mean"),
        "heatmap_max.json": A.heatmap(ds, "max"),
        "hourly_profile.json": A.hourly_profile(ds),
        "incidents.json": A.list_incidents(ds, "incident"),
        "incidents_scheduled.json": A.list_incidents(ds, "scheduled"),
        "incidents_anomaly.json": A.list_incidents(ds, "anomaly"),
        "incidents_all.json": A.list_incidents(ds, "all"),
        "gaps.json": A.list_gaps(ds),
        "etl_meta.json": ds.meta,
    }
    for wd in A.WEEKDAYS_ES:
        files[f"hourly_profile_{A.parse_weekday(wd)}.json"] = A.hourly_profile(ds, wd)
    for name, payload in files.items():
        path = out / name
        path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"{path.relative_to(out.parent.parent)}  {path.stat().st_size / 1024:,.1f} KB")


if __name__ == "__main__":
    main()
