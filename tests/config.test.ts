import assert from "node:assert/strict"
import test from "node:test"
import { stripJsonComments } from "../src/config.ts"

test("JSONC comments preserve URL strings", () => {
  const config = stripJsonComments(`{
    // Endpoint comments may contain URLs too.
    "backend": "openai_compatible",
    "openai_compatible": {
      "baseURL": "http://ichor-svr:8005", /* inline comment */
      "apiKey": "https://example.com/token"
    }
  }`)

  assert.deepEqual(JSON.parse(config), {
    backend: "openai_compatible",
    openai_compatible: {
      baseURL: "http://ichor-svr:8005",
      apiKey: "https://example.com/token",
    },
  })
})

test("JSONC parser handles escaped quotes and block comments", () => {
  const config = stripJsonComments(`{
    "voice": "a \\"quoted\\" voice", /* remove this */
    "mode": "full" // remove this too
  }`)

  assert.deepEqual(JSON.parse(config), { voice: 'a "quoted" voice', mode: "full" })
})
