import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export const WEB_AUDIO_DIR = path.join(os.tmpdir(), "opencode-tts")
const FILE_PREFIX = "opencode-tts-"
const MAX_AGE_MS = 10 * 60_000
const MAX_FILES = 100

type ClipEvent = { seq: number; url: string; extension: string }

export type WebPlaybackPublisher = {
  readonly authToken: string | undefined
  publish(audio: Uint8Array, extension: string): Promise<number>
}

function servicePassword() {
  try {
    const raw = readFileSync(path.join(os.homedir(), ".local", "state", "opencode", "service.json"), "utf8")
    const parsed = JSON.parse(raw) as { pid?: unknown; password?: unknown }
    if (parsed.pid === process.pid && typeof parsed.password === "string" && parsed.password) return parsed.password
  } catch {
    // The standalone server does not have a managed service record.
  }
  return undefined
}

export function resolveServerAuthToken() {
  const password = servicePassword() || process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD
  if (!password) return undefined
  return Buffer.from(`opencode:${password}`, "utf8").toString("base64")
}

function cleanupOldFiles() {
  try {
    const now = Date.now()
    for (const name of readdirSync(WEB_AUDIO_DIR)) {
      if (!name.startsWith(FILE_PREFIX)) continue
      const full = path.join(WEB_AUDIO_DIR, name)
      try {
        if (now - statSync(full).mtimeMs > MAX_AGE_MS) unlinkSync(full)
      } catch {
        // Ignore files already removed.
      }
    }
  } catch {
    // The directory may not exist yet.
  }
}

export function createWebPlaybackPublisher(emitClip: (data: ClipEvent) => Promise<void>): WebPlaybackPublisher {
  const authToken = resolveServerAuthToken()
  const files = new Map<number, { path: string; createdAt: number }>()
  let seq = 0
  cleanupOldFiles()

  const prune = () => {
    const now = Date.now()
    for (const [clipSeq, file] of files) {
      if (now - file.createdAt > MAX_AGE_MS) {
        files.delete(clipSeq)
        try {
          unlinkSync(file.path)
        } catch {
          // Already gone.
        }
      }
    }
    while (files.size > MAX_FILES) {
      const oldest = files.keys().next().value
      if (oldest === undefined) break
      const file = files.get(oldest)
      files.delete(oldest)
      if (!file) continue
      try {
        unlinkSync(file.path)
      } catch {
        // Already gone.
      }
    }
  }

  return {
    authToken,
    async publish(audio, extension) {
      mkdirSync(WEB_AUDIO_DIR, { recursive: true })
      const safeExtension = extension.replace(/[^a-zA-Z0-9]/g, "") || "mp3"
      const fileName = `${FILE_PREFIX}${Date.now()}-${randomBytes(8).toString("hex")}.${safeExtension}`
      const outputPath = path.join(WEB_AUDIO_DIR, fileName)
      writeFileSync(outputPath, audio)
      seq += 1
      const currentSeq = seq
      files.set(currentSeq, { path: outputPath, createdAt: Date.now() })
      prune()
      const query = new URLSearchParams({ "location[directory]": WEB_AUDIO_DIR })
      if (authToken) query.set("auth_token", authToken)
      const url = `/api/fs/read/${encodeURIComponent(fileName)}?${query.toString()}`
      await emitClip({ seq: currentSeq, url, extension: safeExtension })
      return currentSeq
    },
  }
}
