import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync, unlinkSync } from "node:fs"
import path from "node:path"
import { createWebPlaybackPublisher, WEB_AUDIO_DIR } from "../src/web-playback.ts"

test("publishes clips as same-origin file URLs and keeps the audio on disk", async () => {
  const events: Array<{ seq: number; url: string; extension: string }> = []
  const publisher = createWebPlaybackPublisher(async (event) => {
    events.push(event)
  })

  const audio = new Uint8Array([1, 2, 3, 4])
  const seq = await publisher.publish(audio, "mp3")

  assert.equal(seq, 1)
  assert.equal(events.length, 1)
  assert.equal(events[0].seq, 1)
  assert.equal(events[0].extension, "mp3")
  assert.match(events[0].url, /^\/api\/fs\/read\/opencode-tts-[^?]+\.mp3\?/)
  assert.match(events[0].url, /location%5Bdirectory%5D=/)

  const fileName = decodeURIComponent(events[0].url.split("?")[0].split("/").pop() ?? "")
  const outputPath = path.join(WEB_AUDIO_DIR, fileName)
  try {
    assert.deepEqual(new Uint8Array(readFileSync(outputPath)), audio)
  } finally {
    try {
      unlinkSync(outputPath)
    } catch {
      // Already removed.
    }
  }
})

test("includes the server auth token when the server has a password", async () => {
  const previousPassword = process.env.OPENCODE_SERVER_PASSWORD
  process.env.OPENCODE_SERVER_PASSWORD = "test-secret"
  const events: Array<{ seq: number; url: string; extension: string }> = []
  try {
    const publisher = createWebPlaybackPublisher(async (event) => {
      events.push(event)
    })

    await publisher.publish(new Uint8Array([9]), "wav")
    assert.ok(events[0].url.includes("auth_token="))
    assert.equal(publisher.authToken, Buffer.from("opencode:test-secret").toString("base64"))
  } finally {
    if (previousPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
    else process.env.OPENCODE_SERVER_PASSWORD = previousPassword
    const fileName = events[0] ? decodeURIComponent(events[0].url.split("?")[0].split("/").pop() ?? "") : ""
    if (fileName) {
      try {
        unlinkSync(path.join(WEB_AUDIO_DIR, fileName))
      } catch {
        // Already removed.
      }
    }
  }
})

test("defines the OpenCode TTS RPC contract for browser playback and settings", async () => {
  const { TtsRpc } = await import("../src/rpc.ts")
  assert.equal(TtsRpc.id, "opencode-tts")
  assert.ok(TtsRpc.methods.ping)
  assert.ok(TtsRpc.methods.getConfig)
  assert.ok(TtsRpc.methods.updateConfig)
  assert.ok(TtsRpc.events.clip)
})
