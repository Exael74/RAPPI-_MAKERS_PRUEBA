// Si la API falla, toda la sesión cae a los datos de demostración (front/mock), que respetan el contrato.
import { test } from "node:test";
import assert from "node:assert/strict";
import { calls, json, loadApi, net } from "./_env.js";

const api = await loadApi("?api=http://caida.test");
net.routes = () => json({ detail: "boom" }, 500);
const httpCalls = () => calls.filter((c) => c.url.startsWith("http")).length;

test("primer fallo → modo mock, y ya no reintenta la API", async () => {
  const summary = await api.getSummary();
  assert.equal(api.getSource(), "mock");
  assert.equal(summary.kpis.peak.value, 6198472);
  const before = httpCalls();
  await api.getDaily();
  assert.equal(httpCalls(), before);
});

test("mocks de incidentes, huecos, heatmap y perfil horario", async () => {
  const inc = await api.getIncidents("incident");
  assert.ok(inc.length === 3 && inc.every((e) => e.type === "incident"));
  assert.ok((await api.getIncidents("all")).length > inc.length);
  assert.ok(Array.isArray(await api.getGaps()));
  assert.equal((await api.getHeatmap("max")).metric, "max");
  assert.equal((await api.getHeatmap()).metric, "mean");
  assert.equal((await api.getHourlyProfile(6)).length, 24); // 6 = domingo (0 = lunes)
  assert.equal((await api.getHourlyProfile()).length, 24);
});

test("serie: recorte por ventana, 10 s → 1 min, re-muestreo y baseline opcional", async () => {
  const win = { start: "2026-02-10T15:00:00-05:00", end: "2026-02-10T17:00:00-05:00" };
  const s10 = await api.getSeries({ ...win, resolution: "10s" });
  assert.equal(s10.resolution, "1m");
  assert.ok(s10.points.length >= 100 && s10.points.length <= 121);
  assert.ok(s10.points.every(([ts]) => ts >= win.start && ts <= win.end));
  assert.equal((await api.getSeries({ ...win, resolution: "5m", baseline: false })).baseline, null);
  assert.equal((await api.getSeries({ resolution: "1h" })).resolution, "1h");
  const s15 = await api.getSeries({ resolution: "15m" });
  assert.equal(s15.resolution, "15m");
  const [t0, t1] = [Date.parse(s15.points[0][0]), Date.parse(s15.points[1][0])];
  assert.equal(t1 - t0, 15 * 60 * 1000);
  assert.ok(s15.points.some(([, v]) => v === null)); // huecos nocturnos se mantienen como null
});

test("mock inexistente y chat sin API", async () => {
  await assert.rejects(api.sendChat([{ role: "user", content: "hola" }]), api.ChatUnavailableError);
});

test("un mock que falla al cargar se puede reintentar", async () => {
  const realFetch = globalThis.fetch;
  let fail = true;
  globalThis.fetch = async (url, init) => {
    if (fail && String(url).endsWith("gaps.json")) { fail = false; throw new Error("disco"); }
    return realFetch(url, init);
  };
  const fresh = await import("../js/api.js?retry"); // instancia aparte solo para este caso
  net.routes = () => json({}, 500);
  await assert.rejects(fresh.getGaps());
  assert.ok(Array.isArray(await fresh.getGaps()));
  globalThis.fetch = realFetch;
});
