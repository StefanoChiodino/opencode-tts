import assert from "node:assert/strict"
import test from "node:test"
import { createShell } from "../src/shell.ts"

test("runs commands and captures output", async () => {
  const shell = createShell(process.cwd())
  const result = await shell`printf hello`.quiet()
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, "hello")
})

test("nothrow returns a failing exit code", async () => {
  const shell = createShell(process.cwd())
  const result = await shell`exit 7`.nothrow().quiet()
  assert.equal(result.exitCode, 7)
})
