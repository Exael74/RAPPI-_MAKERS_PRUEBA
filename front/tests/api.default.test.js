// Sin ?api ni config: usa el backend local por defecto. Con ?api=mock: fuerza la demo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadApi } from "./_env.js";

test("API_BASE por defecto = backend local", async () => {
  const api = await loadApi("");
  assert.equal(api.API_BASE, api.DEFAULT_API_BASE);
  assert.equal(api.DEFAULT_API_BASE, "http://localhost:8000");
  assert.equal(api.getSource(), "unknown");
});
