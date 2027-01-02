import assert from "node:assert/strict"
import test from "node:test"
import plugin, { OpenCodeTTSPlugin } from "../src/index.ts"

test("exports the OpenCode V2 plugin definition", () => {
  assert.equal(plugin.id, "opencode.tts")
  assert.equal(typeof plugin.setup, "function")
  assert.equal(plugin, OpenCodeTTSPlugin)
})
