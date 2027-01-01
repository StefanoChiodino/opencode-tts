import assert from "node:assert/strict"
import http from "node:http"
import test from "node:test"
import { acquireRemotePlayback } from "../src/remote-playback.ts"

function baseURL(url: string) {
  const parsed = new URL(url)
  parsed.search = ""
  return parsed.toString().replace(/\/$/, "")
}

async function readClipEvent(response: Response) {
  assert.ok(response.body)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes("event: clip")) {
    const { value, done } = await reader.read()
    if (done) throw new Error("SSE stream closed before clip event")
    text += decoder.decode(value, { stream: true })
  }
  reader.releaseLock()
  const block = text.split("\n\n").find((item) => item.includes("event: clip"))
  assert.ok(block)
  const data = block.split("\n").find((line) => line.startsWith("data: "))
  assert.ok(data)
  return JSON.parse(data.slice("data: ".length)) as {
    id: string
    seq: number
    extension: string
    contentType: string
    size: number
    createdAt: number
  }
}

test("serves the receiver page and protects API routes with the token", async () => {
  const handle = await acquireRemotePlayback({ host: "127.0.0.1", port: 0, token: "secret" })
  try {
    assert.equal(handle.listenError, undefined)
    const base = baseURL(handle.url)

    const page = await fetch(`${base}/`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /Enable audio/)

    const health = await fetch(`${base}/healthz`)
    assert.equal(health.status, 200)

    const wrongToken = await fetch(`${base}/events?token=wrong`)
    assert.equal(wrongToken.status, 401)

    const missingClip = await fetch(`${base}/clip/1?token=secret`)
    assert.equal(missingClip.status, 404)

    const wrongTest = await fetch(`${base}/test?token=wrong`)
    assert.equal(wrongTest.status, 401)
  } finally {
    await handle.close()
  }
})

test("publishes clips to SSE subscribers and serves the audio bytes", async () => {
  const handle = await acquireRemotePlayback({ host: "127.0.0.1", port: 0, token: "secret" })
  const controller = new AbortController()
  try {
    const base = baseURL(handle.url)
    const events = await fetch(`${base}/events?token=secret`, { signal: controller.signal })
    assert.equal(events.status, 200)
    assert.match(events.headers.get("content-type") ?? "", /text\/event-stream/)

    const eventPromise = readClipEvent(events)
    const audio = new Uint8Array([1, 2, 3, 4])
    const published = await handle.publish(audio, "mp3", "audio/mpeg")
    assert.equal(published.seq, 1)
    assert.equal(published.delivered, 1)

    const metadata = await eventPromise
    assert.equal(metadata.seq, 1)
    assert.equal(metadata.extension, "mp3")
    assert.equal(metadata.size, 4)

    const clip = await fetch(`${base}/clip/${metadata.seq}?token=secret`)
    assert.equal(clip.status, 200)
    assert.equal(clip.headers.get("content-type"), "audio/mpeg")
    assert.deepEqual(new Uint8Array(await clip.arrayBuffer()), audio)
  } finally {
    controller.abort()
    await handle.close()
  }
})

test("serves raw PCM clips as WAV for browser playback", async () => {
  const handle = await acquireRemotePlayback({ host: "127.0.0.1", port: 0, token: "secret" })
  try {
    const base = baseURL(handle.url)
    const pcm = new Uint8Array([0, 0, 1, 0])
    const published = await handle.publish(pcm, "pcm", "application/octet-stream")
    const clip = await fetch(`${base}/clip/${published.seq}?token=secret`)
    assert.equal(clip.status, 200)
    assert.equal(clip.headers.get("content-type"), "audio/wav")
    const body = new Uint8Array(await clip.arrayBuffer())
    assert.equal(body.byteLength, 44 + pcm.byteLength)
    assert.equal(new TextDecoder().decode(body.subarray(0, 4)), "RIFF")
    assert.equal(new TextDecoder().decode(body.subarray(8, 12)), "WAVE")
    assert.deepEqual(body.subarray(44), pcm)
  } finally {
    await handle.close()
  }
})

test("forwards clips to an existing receiver when the port is already in use", async () => {
  let received:
    | { method?: string; url?: string; contentType?: string; body?: Uint8Array }
    | undefined
  const existing = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    received = {
      method: req.method,
      url: req.url,
      contentType: req.headers["content-type"],
      body: new Uint8Array(Buffer.concat(chunks)),
    }
    const metadata = {
      id: "7-existing",
      seq: 7,
      extension: "mp3",
      contentType: "audio/mpeg",
      size: 3,
      createdAt: Date.now(),
      delivered: 1,
    }
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify(metadata))
  })
  await new Promise<void>((resolve) => existing.listen(0, "127.0.0.1", resolve))
  const address = existing.address()
  assert.ok(address && typeof address === "object")
  const handle = await acquireRemotePlayback({ host: "127.0.0.1", port: address.port, token: "secret" })
  try {
    assert.equal(handle.listenError, undefined)
    const clip = await handle.publish(new Uint8Array([9, 8, 7]), "mp3", "audio/mpeg")
    assert.equal(clip.seq, 7)
    assert.equal(received?.method, "POST")
    assert.ok(received?.url?.startsWith("/publish?"))
    assert.match(received?.url ?? "", /token=secret/)
    assert.equal(received?.contentType, "audio/mpeg")
    assert.deepEqual(received?.body, new Uint8Array([9, 8, 7]))
  } finally {
    await handle.close()
    await new Promise<void>((resolve) => existing.close(() => resolve()))
  }
})

test("publishes a WAV test tone through the test endpoint", async () => {
  const handle = await acquireRemotePlayback({ host: "127.0.0.1", port: 0, token: "secret" })
  const controller = new AbortController()
  try {
    const base = baseURL(handle.url)
    const events = await fetch(`${base}/events?token=secret`, { signal: controller.signal })
    assert.equal(events.status, 200)
    const eventPromise = readClipEvent(events)

    const response = await fetch(`${base}/test?token=secret`)
    assert.equal(response.status, 200)
    const metadata = await eventPromise
    assert.equal(metadata.extension, "wav")
    assert.equal(metadata.contentType, "audio/wav")
    assert.ok(metadata.size > 44)

    const clip = await fetch(`${base}/clip/${metadata.seq}?token=secret`)
    assert.equal(clip.headers.get("content-type"), "audio/wav")
    const body = new Uint8Array(await clip.arrayBuffer())
    assert.equal(new TextDecoder().decode(body.subarray(0, 4)), "RIFF")
  } finally {
    controller.abort()
    await handle.close()
  }
})
