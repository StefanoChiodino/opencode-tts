import { randomBytes, timingSafeEqual } from "node:crypto"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import { REMOTE_PAGE_HTML } from "./remote-page.ts"

export type RemotePlaybackConfig = {
  host?: string
  port?: number
  token?: string
  publicURL?: string
}

export type RemoteClip = {
  readonly seq: number
  readonly id: string
  readonly extension: string
  readonly contentType: string
  readonly size: number
  readonly createdAt: number
  readonly delivered: number
}

export type RemotePlaybackHandle = {
  readonly ready: Promise<void>
  readonly listenError: Error | undefined
  readonly url: string
  publish(audio: Uint8Array, extension: string, contentType?: string): Promise<RemoteClip>
  close(): Promise<void>
}

type StoredClip = RemoteClip & {
  readonly audio: Uint8Array
}

type Subscriber = {
  readonly res: ServerResponse
  readonly timer: NodeJS.Timeout
}

type SharedServer = {
  readonly key: string
  readonly host: string
  readonly port: number
  token: string
  publicURL?: string
  readonly server: http.Server
  ready: Promise<void>
  listenError?: NodeJS.ErrnoException
  clientBaseURL?: string
  actualPort?: number
  seq: number
  refs: number
  readonly clips: Map<number, StoredClip>
  readonly subscribers: Set<Subscriber>
  closed: boolean
}

const REGISTRY_SYMBOL = Symbol.for("opencode-tts.remote-playback.servers")
const CLIP_TTL_MS = 2 * 60_000
const MAX_CLIPS = 50
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024
const REPLAY_WINDOW_MS = 60_000
const HEARTBEAT_MS = 15_000
const DEFAULT_HOST = "127.0.0.1"
const DEFAULT_PORT = 17860

type RegistryGlobal = typeof globalThis & {
  [REGISTRY_SYMBOL]?: Map<string, SharedServer>
}

function registry() {
  const state = globalThis as RegistryGlobal
  if (!state[REGISTRY_SYMBOL]) state[REGISTRY_SYMBOL] = new Map()
  return state[REGISTRY_SYMBOL]
}

function normalizeHost(host: string | undefined) {
  const trimmed = host?.trim()
  return trimmed ? trimmed : DEFAULT_HOST
}

function normalizePort(port: number | undefined) {
  if (port === undefined) return DEFAULT_PORT
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid remotePlayback.port: ${String(port)}`)
  }
  return port
}

function displayHost(host: string) {
  return host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

function receiverURL(shared: SharedServer, token: string) {
  const base = shared.publicURL?.trim() || `http://${displayHost(shared.host)}:${shared.actualPort ?? shared.port}`
  let url: URL
  try {
    url = new URL(base)
  } catch {
    url = new URL(`http://${displayHost(shared.host)}:${shared.actualPort ?? shared.port}`)
  }
  if (token) url.searchParams.set("token", token)
  return url.toString()
}

function safeTokenEqual(expected: string, actual: string | null) {
  if (!expected) return true
  if (!actual) return false
  const left = Buffer.from(expected)
  const right = Buffer.from(actual)
  return left.length === right.length && timingSafeEqual(left, right)
}

function pruneClips(shared: SharedServer) {
  const now = Date.now()
  for (const [seq, clip] of shared.clips) {
    if (now - clip.createdAt > CLIP_TTL_MS) shared.clips.delete(seq)
  }
  while (shared.clips.size > MAX_CLIPS) {
    const oldest = shared.clips.keys().next().value
    if (oldest === undefined) break
    shared.clips.delete(oldest)
  }
}

function contentTypeFor(extension: string, contentType?: string) {
  if (extension === "pcm") return "audio/wav"
  const normalized = contentType?.split(";", 1)[0].trim().toLowerCase()
  if (normalized && normalized !== "application/octet-stream") return normalized
  switch (extension) {
    case "mp3": return "audio/mpeg"
    case "ogg": return "audio/ogg"
    case "aac": return "audio/aac"
    case "m4a": return "audio/mp4"
    case "flac": return "audio/flac"
    case "wav": return "audio/wav"
    default: return "application/octet-stream"
  }
}

export function encodeWavFromPcm16(pcm: Uint8Array, sampleRate = 24000, channels = 1) {
  const dataSize = pcm.byteLength
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)
  const writeString = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index))
  }
  writeString(0, "RIFF")
  view.setUint32(4, 36 + dataSize, true)
  writeString(8, "WAVE")
  writeString(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * 2, true)
  view.setUint16(32, channels * 2, true)
  view.setUint16(34, 16, true)
  writeString(36, "data")
  view.setUint32(40, dataSize, true)
  const output = new Uint8Array(buffer)
  output.set(pcm, 44)
  return output
}

export function createTestTone() {
  const sampleRate = 24000
  const durationSeconds = 0.35
  const samples = Math.floor(sampleRate * durationSeconds)
  const pcm = new Uint8Array(samples * 2)
  const view = new DataView(pcm.buffer)
  for (let index = 0; index < samples; index++) {
    const t = index / sampleRate
    const envelope = Math.min(1, index / 400, (samples - index) / 400)
    const sample = Math.round(Math.sin(2 * Math.PI * 440 * t) * envelope * 0.28 * 32767)
    view.setInt16(index * 2, sample, true)
  }
  return encodeWavFromPcm16(pcm, sampleRate, 1)
}

function writeClipEvent(subscriber: Subscriber, clip: StoredClip) {
  const metadata = {
    id: clip.id,
    seq: clip.seq,
    extension: clip.extension,
    contentType: clip.contentType,
    size: clip.size,
    createdAt: clip.createdAt,
  }
  subscriber.res.write(`id: ${clip.seq}\nevent: clip\ndata: ${JSON.stringify(metadata)}\n\n`)
}

function publishClip(shared: SharedServer, audio: Uint8Array, extension: string, contentType?: string): RemoteClip {
  pruneClips(shared)
  const seq = ++shared.seq
  const id = `${seq}-${randomBytes(6).toString("hex")}`
  const createdAt = Date.now()
  const payload = new Uint8Array(audio)
  const clip: StoredClip = {
    seq,
    id,
    extension,
    contentType: contentTypeFor(extension, contentType),
    size: payload.byteLength,
    createdAt,
    delivered: 0,
    audio: payload,
  }
  shared.clips.set(seq, clip)
  while (shared.clips.size > MAX_CLIPS) {
    const oldest = shared.clips.keys().next().value
    if (oldest === undefined) break
    shared.clips.delete(oldest)
  }

  let delivered = 0
  for (const subscriber of [...shared.subscribers]) {
    try {
      writeClipEvent(subscriber, clip)
      delivered += 1
    } catch {
      clearInterval(subscriber.timer)
      shared.subscribers.delete(subscriber)
      subscriber.res.destroy()
    }
  }
  const { audio: _audio, ...metadata } = clip
  return { ...metadata, delivered }
}

function sendJSON(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  })
  res.end(payload)
}

function serveClip(shared: SharedServer, seq: number, res: ServerResponse) {
  pruneClips(shared)
  const clip = shared.clips.get(seq)
  if (!clip) {
    sendJSON(res, 404, { error: "Clip not found or expired" })
    return
  }
  const body = clip.extension === "pcm" ? encodeWavFromPcm16(clip.audio) : clip.audio
  const contentType = clip.extension === "pcm" ? "audio/wav" : clip.contentType
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Content-Length": body.byteLength,
    "X-Content-Type-Options": "nosniff",
  })
  res.end(Buffer.from(body))
}

function serveEvents(shared: SharedServer, req: IncomingMessage, res: ServerResponse, url: URL) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  })
  res.write("retry: 1000\n: connected\n\n")

  const headerLastID = req.headers["last-event-id"]
  const queryLastID = url.searchParams.get("lastEventId")
  const rawLastID = Array.isArray(headerLastID) ? headerLastID[headerLastID.length - 1] : headerLastID ?? queryLastID
  const lastEventID = rawLastID === null || rawLastID === undefined ? undefined : Number.parseInt(rawLastID, 10)

  const subscriber = {
    res,
    timer: setInterval(() => {
      try {
        res.write(": ping\n\n")
      } catch {
        // The close handler removes dead subscribers.
      }
    }, HEARTBEAT_MS),
  }
  subscriber.timer.unref?.()
  shared.subscribers.add(subscriber)

  if (lastEventID !== undefined && Number.isFinite(lastEventID) && lastEventID >= 0) {
    pruneClips(shared)
    const cutoff = Date.now() - REPLAY_WINDOW_MS
    for (const clip of shared.clips.values()) {
      if (clip.seq > lastEventID && clip.createdAt >= cutoff) {
        try {
          writeClipEvent(subscriber, clip)
        } catch {
          break
        }
      }
    }
  }

  const cleanup = () => {
    clearInterval(subscriber.timer)
    shared.subscribers.delete(subscriber)
  }
  req.on("close", cleanup)
  res.on("close", cleanup)
  res.on("error", cleanup)
}

async function publishViaExistingServer(
  baseURL: string,
  token: string,
  audio: Uint8Array,
  extension: string,
  contentType?: string,
) {
  const url = new URL("/publish", baseURL)
  if (token) url.searchParams.set("token", token)
  url.searchParams.set("extension", extension)
  if (contentType) url.searchParams.set("contentType", contentType)
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": contentType ?? "application/octet-stream" },
    body: Buffer.from(audio) as unknown as BodyInit,
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => "")
    throw new Error(`Remote playback receiver at ${baseURL} rejected the clip: ${response.status}${detail ? ` ${detail}` : ""}`)
  }
  return await response.json() as RemoteClip
}

async function handlePublishRequest(shared: SharedServer, req: IncomingMessage, res: ServerResponse, url: URL) {
  if (req.method !== "POST") {
    sendJSON(res, 405, { error: "Method not allowed" })
    return
  }
  if (!safeTokenEqual(shared.token, url.searchParams.get("token"))) {
    sendJSON(res, 401, { error: "Invalid or missing token" })
    return
  }
  const extension = url.searchParams.get("extension")?.trim() || "mp3"
  const contentType = url.searchParams.get("contentType") ?? undefined
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > MAX_UPLOAD_BYTES) {
      sendJSON(res, 413, { error: "Clip too large" })
      req.destroy()
      return
    }
    chunks.push(buffer)
  }
  try {
    const clip = publishClip(shared, new Uint8Array(Buffer.concat(chunks)), extension, contentType)
    sendJSON(res, 200, clip)
  } catch (error) {
    sendJSON(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}

function handleRequest(shared: SharedServer, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost")
  if (url.pathname === "/publish") {
    void handlePublishRequest(shared, req, res, url)
    return
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJSON(res, 405, { error: "Method not allowed" })
    return
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    })
    res.end(req.method === "HEAD" ? undefined : REMOTE_PAGE_HTML)
    return
  }
  if (url.pathname === "/favicon.ico") {
    res.writeHead(204)
    res.end()
    return
  }
  if (url.pathname === "/healthz") {
    sendJSON(res, 200, { ok: true })
    return
  }

  if (!safeTokenEqual(shared.token, url.searchParams.get("token"))) {
    sendJSON(res, 401, { error: "Invalid or missing token" })
    return
  }

  if (url.pathname === "/events") {
    serveEvents(shared, req, res, url)
    return
  }
  if (url.pathname.startsWith("/clip/")) {
    const seq = Number.parseInt(decodeURIComponent(url.pathname.slice("/clip/".length)), 10)
    if (!Number.isFinite(seq) || seq < 1) {
      sendJSON(res, 400, { error: "Invalid clip ID" })
      return
    }
    serveClip(shared, seq, res)
    return
  }
  if (url.pathname === "/test") {
    publishClip(shared, createTestTone(), "wav", "audio/wav")
    sendJSON(res, 200, { ok: true })
    return
  }
  sendJSON(res, 404, { error: "Not found" })
}

function createSharedServer(key: string, host: string, port: number, token: string, publicURL?: string): SharedServer {
  let shared: SharedServer
  const server = http.createServer((req, res) => handleRequest(shared, req, res))
  shared = {
    key,
    host,
    port,
    token,
    publicURL,
    server,
    ready: Promise.resolve(),
    seq: 0,
    refs: 0,
    clips: new Map(),
    subscribers: new Set(),
    closed: false,
  }
  shared.ready = new Promise((resolve) => {
    const onError = (error: Error) => {
      shared.listenError = error as NodeJS.ErrnoException
      resolve()
    }
    server.once("error", onError)
    server.listen(port, host, () => {
      server.off("error", onError)
      const address = server.address()
      if (address && typeof address === "object") shared.actualPort = address.port
      server.on("error", (error) => {
        shared.listenError = error as NodeJS.ErrnoException
      })
      resolve()
    })
  })
  return shared
}

async function closeShared(shared: SharedServer) {
  for (const subscriber of shared.subscribers) {
    clearInterval(subscriber.timer)
    try {
      subscriber.res.end()
    } catch {
      // The connection may already be gone.
    }
  }
  shared.subscribers.clear()
  await new Promise<void>((resolve) => {
    if (!shared.server.listening) {
      resolve()
      return
    }
    shared.server.close(() => resolve())
    shared.server.closeAllConnections?.()
  })
}

export async function acquireRemotePlayback(config: RemotePlaybackConfig): Promise<RemotePlaybackHandle> {
  const host = normalizeHost(config.host)
  const port = normalizePort(config.port)
  const token = config.token ?? ""
  const key = `${host}:${port}`
  let shared = registry().get(key)
  if (!shared || shared.closed) {
    shared = createSharedServer(key, host, port, token, config.publicURL)
    registry().set(key, shared)
  }
  shared.refs += 1
  shared.token = token
  if (config.publicURL !== undefined) shared.publicURL = config.publicURL
  const acquired = shared
  await acquired.ready
  if (acquired.listenError?.code === "EADDRINUSE" && !acquired.clientBaseURL) {
    // Another OpenCode process already owns the receiver port (for example the
    // background service and a standalone `opencode serve`). Publish through it.
    acquired.clientBaseURL = `http://${displayHost(acquired.host)}:${acquired.port}`
  }

  let closed = false
  return {
    ready: acquired.ready,
    get listenError() {
      return acquired.clientBaseURL ? undefined : acquired.listenError
    },
    get url() {
      if (acquired.clientBaseURL) {
        return receiverURL({ ...acquired, host: displayHost(acquired.host), actualPort: acquired.port }, acquired.token)
      }
      return receiverURL(acquired, acquired.token)
    },
    async publish(audio, extension, contentType) {
      if (closed) throw new Error("Remote playback is already closed")
      if (acquired.clientBaseURL) {
        return publishViaExistingServer(acquired.clientBaseURL, acquired.token, audio, extension, contentType)
      }
      if (acquired.listenError) {
        const address = acquired.port === 0 ? "an ephemeral port" : `${acquired.host}:${acquired.port}`
        throw new Error(`Remote playback server could not listen on ${address}: ${acquired.listenError.message}`)
      }
      return publishClip(acquired, audio, extension, contentType)
    },
    async close() {
      if (closed) return
      closed = true
      acquired.refs -= 1
      if (acquired.refs <= 0) {
        acquired.closed = true
        if (registry().get(key) === acquired) registry().delete(key)
        await closeShared(acquired)
      }
    },
  }
}

export function parseRemotePlaybackConfig(value: unknown) {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {}
  return {
    host: typeof record.host === "string" ? record.host : undefined,
    port: typeof record.port === "number" ? record.port : undefined,
    token: typeof record.token === "string" ? record.token : undefined,
    publicURL: typeof record.publicURL === "string" ? record.publicURL : undefined,
  } satisfies RemotePlaybackConfig
}

export { DEFAULT_HOST, DEFAULT_PORT }
