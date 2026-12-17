// ?api=mock fuerza los datos de demostración desde el inicio, sin tocar la red.
import { test } from "node:test";
import assert from "node:assert/strict";
import { calls, loadApi } from "./_env.js";

const api = await loadApi("?api=mock");

test("modo mock desde el arranque y sin llamadas HTTP", async () => {
  assert.equal(api.getSource(), "mock");
  const daily = await api.getDaily();
  assert.equal(daily.length, 11);
  assert.ok(calls.every((c) => c.url.startsWith("file:")));
  await assert.rejects(api.sendChat([]), (e) => e instanceof api.ChatUnavailableError && e.reason === "mock");
});
