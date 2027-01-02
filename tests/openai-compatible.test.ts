import assert from "node:assert/strict"
import test from "node:test"
import { requestSpeech } from "../src/openai-compatible.ts"

function response(body: BodyInit, init?: ResponseInit) {
  return new Response(body, init)
}

test("requests OpenAI-compatible speech without authentication", async () => {
  let request: { url: string; init?: RequestInit } | undefined
  const fetcher: typeof fetch = async (input, init) => {
    request = { url: String(input), init }
    return response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/mpeg" } })
  }

  const result = await requestSpeech("Hello world", "narrator-male", {
    baseURL: "http://ichor-svr:8005/",
    model: "breeze-tts-2",
  }, fetcher)

  assert.equal(request?.url, "http://ichor-svr:8005/v1/audio/speech")
  assert.equal(request?.init?.method, "POST")
  assert.deepEqual(JSON.parse(String(request?.init?.body)), {
    input: "Hello world",
    voice: "narrator-male",
    response_format: "mp3",
    model: "breeze-tts-2",
  })
  assert.deepEqual(request?.init?.headers, { "Content-Type": "application/json" })
  assert.equal(result.extension, "mp3")
  assert.deepEqual(result.audio, new Uint8Array([1, 2, 3]))
})

test("supports a /v1 base URL, an API key, and response formats", async () => {
  let request: { url: string; init?: RequestInit } | undefined
  const fetcher: typeof fetch = async (input, init) => {
    request = { url: String(input), init }
    return response(new Uint8Array([4, 5]), { headers: { "Content-Type": "audio/wav; charset=binary" } })
  }

  const result = await requestSpeech("Hello", undefined, {
    baseURL: "http://localhost:8000/v1",
    apiKey: "secret",
    responseFormat: "wav",
  }, fetcher)

  assert.equal(request?.url, "http://localhost:8000/v1/audio/speech")
  assert.deepEqual(request?.init?.headers, {
    "Content-Type": "application/json",
    Authorization: "Bearer secret",
  })
  assert.deepEqual(JSON.parse(String(request?.init?.body)), { input: "Hello", response_format: "wav" })
  assert.equal(result.extension, "wav")
})

test("uses the response content type to select the audio extension", async () => {
  const fetcher: typeof fetch = async () => response(new Uint8Array([1]), {
    headers: { "Content-Type": "audio/ogg" },
  })

  const result = await requestSpeech("Hello", undefined, {
    baseURL: "http://localhost:8000",
    responseFormat: "opus",
  }, fetcher)

  assert.equal(result.extension, "ogg")
})

test("preserves raw PCM responses with a generic content type", async () => {
  const fetcher: typeof fetch = async () => response(new Uint8Array([1, 2]), {
    headers: { "Content-Type": "application/octet-stream" },
  })

  const result = await requestSpeech("Hello", undefined, {
    baseURL: "http://localhost:8000",
    responseFormat: "pcm",
  }, fetcher)

  assert.equal(result.extension, "pcm")
})

test("requires a base URL", async () => {
  await assert.rejects(
    requestSpeech("Hello", undefined, { baseURL: "" }),
    /openai_compatible.baseURL is required/,
  )
})

test("includes the server error in request failures", async () => {
  const fetcher: typeof fetch = async () => response(JSON.stringify({ detail: "unknown voice" }), { status: 404 })

  await assert.rejects(
    requestSpeech("Hello", "missing", { baseURL: "http://localhost:8000" }, fetcher),
    /404.*unknown voice/,
  )
})

test("rejects unsupported audio content types", async () => {
  const fetcher: typeof fetch = async () => response("not audio", { headers: { "Content-Type": "application/json" } })

  await assert.rejects(
    requestSpeech("Hello", undefined, { baseURL: "http://localhost:8000" }, fetcher),
    /Unsupported OpenAI-compatible TTS audio format: application\/json/,
  )
})
