"""Contrato HTTP: status y shape de cada endpoint."""
import pytest
from fastapi.testclient import TestClient

from app.main import app

ISO = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-05:00$"


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def _is_iso(s):
    import re
    return isinstance(s, str) and re.match(ISO, s) is not None


def test_health(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "points": 67141}


def test_summary(client):
    j = client.get("/api/summary").json()
    assert set(j) >= {"metric", "range", "coverage", "kpis"}
    assert j["metric"]["name"] == "synthetic_monitoring_visible_stores"
    assert j["metric"]["interval_seconds"] == 10 and j["metric"]["timezone"] == "America/Bogota"
    assert set(j["coverage"]) >= {"points", "expected_points", "pct", "gaps_count", "missing_minutes"}
    k = j["kpis"]
    assert set(k) >= {"peak", "avg_peak_hours", "peak_hours", "median_daily_peak", "incidents_count",
                      "degraded_minutes", "lost_store_minutes", "availability_vs_baseline_pct"}
    assert k["peak"]["value"] == 6198472 and k["peak"]["ts"] == "2026-02-06T16:01:10-05:00"
    assert k["incidents_count"] == 3 and k["peak_hours"] == "15:00-18:00"
    assert j["range"] == {"start": "2026-02-01T06:11:20-05:00", "end": "2026-02-11T15:00:00-05:00"}


@pytest.mark.parametrize("q,res", [("", "5m"), ("?resolution=1h", "1h"),
                                   ("?start=2026-02-10T15:00:00-05:00&end=2026-02-10T16:00:00-05:00&resolution=10s&baseline=true", "10s")])
def test_series(client, q, res):
    r = client.get("/api/series" + q)
    assert r.status_code == 200
    j = r.json()
    assert j["resolution"] == res
    assert all(_is_iso(p[0]) and (p[1] is None or isinstance(p[1], (int, float))) for p in j["points"])
    if "baseline=true" in q:
        assert isinstance(j["baseline"], list) and len(j["baseline"]) == len(j["points"])
    else:
        assert j["baseline"] is None


def test_daily(client):
    j = client.get("/api/daily").json()
    assert len(j) == 11
    keys = {"date", "weekday", "min", "max", "mean", "median_afternoon", "peak_ts", "coverage_pct",
            "is_partial", "incidents"}
    assert all(keys <= set(r) for r in j)
    assert j[0]["weekday"] == "domingo" and j[1]["weekday"] == "lunes"
    assert j[-1]["is_partial"] is True
    assert {r["date"]: r["incidents"] for r in j}["2026-02-10"] == 1


def test_heatmap(client):
    for m in ("mean", "max"):
        j = client.get(f"/api/heatmap?metric={m}").json()
        assert len(j["days"]) == 11 and j["hours"] == list(range(24))
        assert len(j["cells"]) == 11 * 24
        assert all(len(c) == 3 for c in j["cells"])


@pytest.mark.parametrize("wd", ["", "?weekday=lunes", "?weekday=miércoles", "?weekday=6"])
def test_hourly_profile(client, wd):
    r = client.get("/api/hourly-profile" + wd)
    assert r.status_code == 200
    j = r.json()
    assert [x["hour"] for x in j] == list(range(24))
    assert all({"mean", "median", "p10", "p90"} <= set(x) for x in j)


def test_incidents(client):
    j = client.get("/api/incidents").json()
    assert len(j) == 3 and all(e["type"] == "incident" for e in j)
    assert [e["start"] for e in j] == sorted(e["start"] for e in j)
    keys = {"id", "type", "start", "end", "duration_min", "baseline_value", "min_value", "min_ts",
            "drop_pct", "severity", "lost_store_minutes", "description"}
    assert all(keys <= set(e) for e in j)
    assert j[-1]["id"] == "inc-2026-02-10-1524"
    sched = client.get("/api/incidents?type=scheduled").json()
    assert sched and all(e["type"] == "scheduled" for e in sched)
    big = client.get("/api/incidents?min_drop=60").json()
    assert [e["id"] for e in big] == ["inc-2026-02-10-1524"]
    alls = client.get("/api/incidents?type=all").json()
    assert len(alls) > len(j) + len(sched) - 1


def test_gaps(client):
    j = client.get("/api/gaps").json()
    assert all({"start", "end", "duration_min", "kind"} <= set(g) for g in j)
    assert any(g["start"] == "2026-02-08T19:00:00-05:00" and g["kind"] == "missing" for g in j)


def test_value_at(client):
    j = client.get("/api/value-at", params={"ts": "2026-02-10T15:40:00-05:00"}).json()
    assert set(j) >= {"ts", "value", "in_gap", "baseline"}
    assert j["in_gap"] is False and j["value"] < 2_000_000


def test_stats_and_compare(client):
    j = client.get("/api/stats?start=2026-02-06&end=2026-02-06").json()
    assert set(j) >= {"start", "end", "min", "min_ts", "max", "max_ts", "mean", "median", "points", "coverage_pct"}
    assert j["max"] == 6198472
    c = client.get("/api/compare?a_start=2026-02-02&a_end=2026-02-02&b_start=2026-02-03&b_end=2026-02-03").json()
    assert set(c) >= {"a", "b", "diff", "diff_pct"}


@pytest.mark.parametrize("url", [
    "/api/series?resolution=2m", "/api/series?start=foo", "/api/series?start=2026-02-05&end=2026-02-04",
    "/api/heatmap?metric=sum", "/api/hourly-profile?weekday=x", "/api/incidents?type=x",
    "/api/incidents?min_drop=abc", "/api/value-at", "/api/compare?a_start=2026-02-01",
])
def test_bad_params_400(client, url):
    r = client.get(url)
    assert r.status_code == 400
    assert "detail" in r.json()


def test_chat_validation(client):
    r = client.post("/api/chat", json={"message": "hola"})
    assert r.status_code == 400
