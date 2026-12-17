// Modo live: querystrings, conversión de fechas a -05:00 y notificación de la fuente.
import { test } from "node:test";
import assert from "node:assert/strict";
import { calls, json, loadApi, net } from "./_env.js";

const api = await loadApi("?api=http://api.test/");

test("API_BASE desde ?api= (sin barra final)", () => {
  assert.equal(api.API_BASE, "http://api.test");
});

test("endpoints y fuente 'live'", async () => {
  const seen = [];
  const off = api.onSourceChange((m) => seen.push(m));
  net.routes = (url) => json({ ok: url });
  assert.equal(api.getSource(), "unknown");
  await api.getSummary();
  await api.getHeatmap("max");
  await api.getHeatmap();
  await api.getHourlyProfile(0);
  await api.getHourlyProfile();
  await api.getIncidents();
  await api.getDaily();
  await api.getGaps();
  const s = await api.getSeries({ start: "2026-02-10T20:00:00Z", end: "2026-02-10", resolution: "1m" });
  await api.getSeries();
  const seriesPath = "/api/series?start=2026-02-10T15%3A00%3A00-05%3A00&end=2026-02-10T00%3A00%3A00-05%3A00&resolution=1m&baseline=true";
  assert.equal(s.ok, "http://api.test" + seriesPath);
  assert.deepEqual(calls.map((c) => c.url.replace("http://api.test", "")), [
    "/api/summary", "/api/heatmap?metric=max", "/api/heatmap?metric=mean", "/api/hourly-profile?weekday=0",
    "/api/hourly-profile", "/api/incidents?type=all", "/api/daily", "/api/gaps", seriesPath,
    "/api/series?resolution=5m&baseline=true",
  ]);
  assert.ok(calls.every((c) => c.init.headers.Accept === "application/json"));
  assert.equal(api.getSource(), "live");
  assert.deepEqual(seen, ["live"]); // solo notifica cambios reales
  off();
});
