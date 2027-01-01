import { Plugin } from "@opencode/plugin"
import { randomBytes } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { requestSpeech } from "./openai-compatible.ts"
import { stripJsonComments } from "./config.ts"
import { acquireRemotePlayback, parseRemotePlaybackConfig, type RemotePlaybackHandle } from "./remote-playback.ts"
import { createShell, type Shell } from "./shell.ts"

type PluginContext = Plugin.Context
type GenerateTextInput = Parameters<PluginContext["experimental"]["generate"]["text"]>[0]
type ModelReference = NonNullable<GenerateTextInput["model"]>
type SessionID = Parameters<PluginContext["session"]["get"]>[0]["sessionID"]
type CommandInvocation = {
  sessionID: SessionID
  prompt: { text: string }
}

type SummaryModel = {
  providerID: string
  modelID: string
}

type AssistantMessage = {
  messageID: string
  providerID?: string
  modelID?: string
}

type TTSPluginConfig = {
  enabled?: boolean
  mode?: "full" | "summary"
  debug?: boolean
  backend?: "edge_tts" | "openai_compatible" | "say"
  playback?: "local" | "remote"
  remotePlayback?: {
    host?: string
    port?: number
    token?: string
    publicURL?: string
  }
  voice?: string
  openai_compatible?: {
    baseURL?: string
    apiKey?: string
    model?: string
    voice?: string
    responseFormat?: "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm"
  }
  summaryLength?: string
  summaryProvider?: string
  summaryModel?: string
  edge_tts?: {
    command?: string[]
    voice?: string
    rate?: string
    volume?: string
  }
}

const spokenAssistantMessages = new Set<string>()
const inFlightSessions = new Set<string>()
const latestAssistantMessageBySession = new Map<string, AssistantMessage>()
const assistantTextPartsByMessage = new Map<string, Map<number, string>>()
const seenEventIds = new Set<string>()
const MAX_SEEN_EVENT_IDS = 1000

let ttsMode: "full" | "summary" = "summary"
let ttsEnabled = true
let currentPluginConfig: TTSPluginConfig = {}
const DEFAULT_SUMMARY_LENGTH = "2 sentences"
const DEFAULT_EDGE_TTS_COMMAND = ["edge-tts"]
const OPENCODE_DIR = path.join(os.homedir(), ".config", "opencode")
const VENV_DIR = path.join(OPENCODE_DIR, "tts-venv")
const VENV_PYTHON = path.join(VENV_DIR, process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python")
const VENV_EDGE_TTS_COMMAND = [VENV_PYTHON, "-m", "edge_tts"]
const DEFAULT_EDGE_TTS_VOICE = "en-US-AvaNeural"
const DEFAULT_EDGE_TTS_RATE = "+25%"
const DEFAULT_EDGE_TTS_VOLUME = "+0%"
const PLUGIN_CONFIG_PATHS = [
  path.join(OPENCODE_DIR, "plugins", "opencode-tts.jsonc"),
  path.join(OPENCODE_DIR, "plugin", "opencode-tts.jsonc"),
]
const LOG_PATH = path.join(OPENCODE_DIR, "logs", "opencode-tts.log")

function normalizeText(value: string) {
  return value.replace(/\s+/g, " ").trim()
}

function stripThinkingTags(value: string) {
  return value
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<\/?think>/gi, " ")
    .replace(/<reflection>[\s\S]*?<\/reflection>/gi, " ")
    .replace(/<\/?reflection>/gi, " ")
}

function sanitizeForSpeech(value: string) {
  return normalizeText(stripThinkingTags(value))
}

function logLine(message: string, extra?: unknown) {
  try {
    const config = getPluginConfig()
    if (!config.debug) return
    mkdirSync(path.dirname(LOG_PATH), { recursive: true })
    const suffix = extra === undefined ? "" : ` ${JSON.stringify(extra)}`
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${message}${suffix}\n`)
  } catch {
    // Ignore logging failures.
  }
}

function normalizePluginConfig(config?: TTSPluginConfig): TTSPluginConfig {
  return config ?? {}
}

function loadPluginConfigFromDisk(): TTSPluginConfig {
  for (const configPath of PLUGIN_CONFIG_PATHS) {
    try {
      const content = readFileSync(configPath, "utf8")
      return normalizePluginConfig(JSON.parse(stripJsonComments(content)) as TTSPluginConfig)
    } catch {
      // Try the next supported location.
    }
  }
  return {}
}

function setPluginConfig(config?: TTSPluginConfig) {
  currentPluginConfig = normalizePluginConfig(config)
}

function savePluginConfig(patch: Partial<TTSPluginConfig>) {
  const updated = { ...currentPluginConfig, ...patch }
  setPluginConfig(updated)
  try {
    const configPath = PLUGIN_CONFIG_PATHS[0]
    const dir = path.dirname(configPath)
    mkdirSync(dir, { recursive: true })
    writeFileSync(configPath, JSON.stringify(updated, null, 2), "utf8")
  } catch (err) {
    logLine("savePluginConfig.error", serializeUnknown(err))
  }
}

function getPluginConfig() {
  const diskConfig = loadPluginConfigFromDisk()
  if (Object.keys(diskConfig).length > 0) currentPluginConfig = diskConfig
  return currentPluginConfig
}

function ensureRemotePlaybackToken(config: TTSPluginConfig) {
  if (config.playback !== "remote") return config
  if (config.remotePlayback?.token !== undefined) return config
  const token = randomBytes(24).toString("base64url")
  const remotePlayback = { ...config.remotePlayback, token }
  const updated = { ...config, remotePlayback }
  setPluginConfig(updated)
  savePluginConfig({ remotePlayback })
  return updated
}

type RemotePlaybackManager = {
  acquire(config: TTSPluginConfig): Promise<RemotePlaybackHandle | undefined>
  publish(config: TTSPluginConfig, audio: Uint8Array, extension: string, contentType?: string): Promise<void>
  close(): Promise<void>
}

function createRemotePlaybackManager(): RemotePlaybackManager {
  const handles = new Map<string, RemotePlaybackHandle>()
  const acquire = async (config: TTSPluginConfig) => {
    if (config.playback !== "remote") return undefined
    const ensured = ensureRemotePlaybackToken(config)
    const remote = parseRemotePlaybackConfig(ensured.remotePlayback)
    const key = [remote.host ?? "", remote.port ?? "", remote.token ?? "", remote.publicURL ?? ""].join("\0")
    const existing = handles.get(key)
    if (existing) return existing
    const handle = await acquireRemotePlayback(remote)
    handles.set(key, handle)
    if (handle.listenError) {
      logLine("remote_playback.listen.error", { error: handle.listenError.message })
    } else {
      logLine("remote_playback.ready", { url: handle.url })
    }
    return handle
  }
  return {
    acquire,
    async publish(config, audio, extension, contentType) {
      const handle = await acquire(config)
      if (!handle) throw new Error("Remote playback is not enabled")
      const clip = await handle.publish(audio, extension, contentType)
      logLine("remote_playback.published", {
        seq: clip.seq,
        extension,
        size: audio.byteLength,
        delivered: clip.delivered,
      })
      if (clip.delivered === 0) logLine("remote_playback.no_subscribers", { seq: clip.seq })
    },
    async close() {
      const active = [...handles.values()]
      handles.clear()
      await Promise.all(active.map((handle) => handle.close()))
    },
  }
}

async function findPython(shell: Shell): Promise<string | undefined> {
  for (const candidate of ["python3", "python"]) {
    const check = await shell`${candidate} --version`.nothrow().quiet()
    if (check.exitCode === 0) return candidate
  }
  return undefined
}

async function ensureEdgeTts(shell: Shell): Promise<void> {
  const venvCheck = await shell`${VENV_PYTHON} -c "import edge_tts"`.nothrow().quiet()
  if (venvCheck.exitCode === 0) return

  logLine("edge_tts.install.start", { venvDir: VENV_DIR })
  const python = await findPython(shell)
  if (!python) {
    logLine("edge_tts.install.no-python")
    return
  }

  const venvSetup = await shell`${python} -m venv ${VENV_DIR}`.nothrow().quiet()
  if (venvSetup.exitCode !== 0) {
    logLine("edge_tts.install.venv-failed", { stderr: venvSetup.stderr })
    return
  }

  const install = await shell`${VENV_PYTHON} -m pip install --quiet edge-tts`.nothrow().quiet()
  if (install.exitCode !== 0) {
    logLine("edge_tts.install.pip-failed", { stderr: install.stderr })
    return
  }
  logLine("edge_tts.install.success")
}

async function resolveEdgeTtsCommand(shell: Shell, configured?: string[]) {
  if (configured?.length) return configured

  await ensureEdgeTts(shell)
  const venvCheck = await shell`${VENV_PYTHON} -c "import edge_tts"`.nothrow().quiet()
  if (venvCheck.exitCode === 0) return VENV_EDGE_TTS_COMMAND

  const binary = await shell`command -v edge-tts`.nothrow().quiet()
  if (binary.exitCode === 0) return DEFAULT_EDGE_TTS_COMMAND

  const pythonModule = await shell`python3 -c "import edge_tts"`.nothrow().quiet()
  if (pythonModule.exitCode === 0) return ["python3", "-m", "edge_tts"]
  return DEFAULT_EDGE_TTS_COMMAND
}

function textFromContent(content: unknown): string {
  if (!Array.isArray(content)) return ""
  return content
    .filter((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text")
    .map((part) => String((part as { text?: unknown }).text ?? ""))
    .join("")
}

function serializeUnknown(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack }
  }
  if (!value || typeof value !== "object") return value

  const record = value as Record<string, unknown>
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (key === "request") continue
    if (key === "response" && entry && typeof entry === "object") {
      const response = entry as Response
      output.response = { status: response.status, statusText: response.statusText, ok: response.ok, url: response.url }
      continue
    }
    output[key] = entry
  }
  return output
}

function fallbackSummaryFromText(text: string) {
  return sanitizeForSpeech(text).split(/\s+/).filter(Boolean).slice(0, 40).join(" ")
}

function parseModel(model: string): SummaryModel {
  const [providerID, ...rest] = model.split("/")
  return { providerID, modelID: rest.join("/") }
}

function readLegacyModelConfig(directory: string): { model?: string; small_model?: string } {
  const paths = [
    path.join(OPENCODE_DIR, "opencode.json"),
    path.join(OPENCODE_DIR, "opencode.jsonc"),
    path.join(directory, "opencode.json"),
    path.join(directory, "opencode.jsonc"),
  ]
  const config: { model?: string; small_model?: string } = {}
  for (const configPath of paths) {
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(configPath, "utf8"))) as {
        model?: unknown
        small_model?: unknown
      }
      if (typeof parsed.model === "string") config.model = parsed.model
      if (typeof parsed.small_model === "string") config.small_model = parsed.small_model
    } catch {
      // Configuration is optional; generation can use the active model instead.
    }
  }
  return config
}

async function resolveSummaryModel(ctx: PluginContext, directory: string, source?: SummaryModel) {
  const pluginConfig = getPluginConfig()
  if (pluginConfig.summaryProvider && pluginConfig.summaryModel) {
    return { providerID: pluginConfig.summaryProvider, modelID: pluginConfig.summaryModel }
  }

  if (source?.providerID && source.modelID) return source

  try {
    const result = await ctx.model.default()
    const model = (result && typeof result === "object" && "data" in result ? result.data : result) as {
      providerID: string
      id?: string
      modelID?: string
    } | null
    if (model?.providerID) {
      const modelID = model.modelID ?? model.id
      if (modelID) return { providerID: model.providerID, modelID }
    }
  } catch (error) {
    logLine("summarize.default-model.error", serializeUnknown(error))
  }

  const legacy = readLegacyModelConfig(directory)
  if (legacy.small_model) return parseModel(legacy.small_model)
  if (legacy.model) return parseModel(legacy.model)

  return undefined
}

function modelReference(model: SummaryModel): ModelReference {
  return { providerID: model.providerID, id: model.modelID } as ModelReference
}

async function summarizeText(ctx: PluginContext, directory: string, inputText: string, sourceModel?: SummaryModel) {
  logLine("summarize.start", { directory, inputLength: inputText.length, sourceModel })
  const summaryModel = await resolveSummaryModel(ctx, directory, sourceModel)
  logLine("summarize.model", { summaryModel })
  if (!summaryModel) throw new Error("no model available for summarization")

  const summaryLength = getPluginConfig().summaryLength ?? DEFAULT_SUMMARY_LENGTH
  const summaryPrompt = [
    `Summarize the following assistant response as spoken audio copy in ${summaryLength}.`,
    "Keep concrete facts, decisions, and next actions.",
    "Do not mention that this is a summary.",
    "Paraphrase instead of copying the opening words when possible.",
    "Never output chain-of-thought, think tags, reflection tags, or XML-like tags.",
    "Do not use bullets, numbering, markdown, or preamble.",
    "",
    sanitizeForSpeech(inputText),
  ].join("\n")

  logLine("summarize.request", { model: summaryModel })
  const response = await ctx.experimental.generate.text({
    prompt: summaryPrompt,
    model: modelReference(summaryModel),
  })
  const summary = sanitizeForSpeech(response.text)
  logLine("summarize.response.text", { summary })
  if (!summary) throw new Error("summary model returned no text")
  logLine("summarize.success", { summary })
  return summary
}

function summarizeOutput(stderr: string) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-2)
    .join(" ")
}

async function playAudio(shell: Shell, outputPath: string, extension?: string) {
  if (process.platform === "darwin" && extension !== "pcm") {
    const result = await shell`/usr/bin/afplay ${outputPath}`.nothrow().quiet()
    if (result.exitCode !== 0) {
      logLine("tts.playback.afplay.failed", { outputPath, exitCode: result.exitCode, stderr: summarizeOutput(result.stderr) })
      throw new Error(`Audio playback failed: afplay exited with code ${result.exitCode}${result.stderr ? `: ${summarizeOutput(result.stderr)}` : ""}`)
    }
    logLine("tts.playback.afplay.success", { outputPath })
    return
  }

  const ffplay = await shell`command -v ffplay`.nothrow().quiet()
  if (ffplay.exitCode === 0) {
    const result = extension === "pcm"
      ? await shell`ffplay -nodisp -autoexit -loglevel error -f s16le -ar 24000 -ac 1 ${outputPath}`.nothrow().quiet()
      : await shell`ffplay -nodisp -autoexit -loglevel error ${outputPath}`.nothrow().quiet()
    if (result.exitCode !== 0 || result.stderr.trim()) {
      logLine("tts.playback.ffplay.failed", { outputPath, exitCode: result.exitCode, stderr: summarizeOutput(result.stderr) })
      throw new Error(`Audio playback failed: ffplay could not open an audio output${result.stderr ? `: ${summarizeOutput(result.stderr)}` : ` (exit code ${result.exitCode})`}`)
    }
    logLine("tts.playback.ffplay.success", { outputPath })
    return
  }

  const mpg123 = await shell`command -v mpg123`.nothrow().quiet()
  if (mpg123.exitCode === 0 && extension !== "pcm") {
    const result = await shell`mpg123 -q ${outputPath}`.nothrow().quiet()
    if (result.exitCode !== 0 || result.stderr.trim()) {
      logLine("tts.playback.mpg123.failed", { outputPath, exitCode: result.exitCode, stderr: summarizeOutput(result.stderr) })
      throw new Error(`Audio playback failed: mpg123 could not open an audio output${result.stderr ? `: ${summarizeOutput(result.stderr)}` : ` (exit code ${result.exitCode})`}`)
    }
    logLine("tts.playback.mpg123.success", { outputPath })
    return
  }
  throw new Error(`No audio player found for ${extension ?? "audio"} output. Install ffplay or mpg123.`)
}

async function outputAudio(
  shell: Shell,
  remote: RemotePlaybackManager,
  config: TTSPluginConfig,
  audio: Uint8Array,
  extension: string,
  contentType?: string,
) {
  if (config.playback === "remote") {
    await remote.publish(config, audio, extension, contentType)
    return
  }
  const outputPath = path.join(
    os.tmpdir(),
    `opencode-tts-${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`,
  )
  try {
    await writeFile(outputPath, audio)
    await playAudio(shell, outputPath, extension)
  } finally {
    try {
      unlinkSync(outputPath)
    } catch {
      // Ignore cleanup failures for temporary audio files.
    }
  }
}

async function runTts(shell: Shell, remote: RemotePlaybackManager, text: string, voice?: string) {
  const normalized = sanitizeForSpeech(text)
  if (!normalized) return
  const config = getPluginConfig()
  const backend = config.backend ?? "edge_tts"

  if (backend === "openai_compatible") {
    const endpoint = config.openai_compatible
    if (!endpoint?.baseURL) {
      throw new Error("Set openai_compatible.baseURL when using the openai_compatible backend")
    }
    const result = await requestSpeech(normalized, voice ?? endpoint.voice ?? config.voice, {
      ...endpoint,
      baseURL: endpoint.baseURL,
    })
    logLine("tts.openai_compatible.generated", {
      baseURL: endpoint.baseURL,
      contentType: result.contentType,
      size: result.audio.byteLength,
    })
    await outputAudio(shell, remote, config, result.audio, result.extension, result.contentType)
    return
  }

  if (backend === "edge_tts") {
    const command = await resolveEdgeTtsCommand(shell, config.edge_tts?.command)
    const edgeVoice = voice ?? config.voice ?? config.edge_tts?.voice ?? DEFAULT_EDGE_TTS_VOICE
    const rate = config.edge_tts?.rate ?? DEFAULT_EDGE_TTS_RATE
    const volume = config.edge_tts?.volume ?? DEFAULT_EDGE_TTS_VOLUME
    const outputPath = path.join(
      os.tmpdir(),
      `opencode-tts-${Date.now()}-${Math.random().toString(36).slice(2)}.mp3`,
    )
    try {
      logLine("tts.edge_tts.start", { command, voice: edgeVoice, rate, volume, outputPath })
      const escaped = command.map((item) => shell.escape(item)).join(" ")
      const runner = shell.nothrow()
      const tts = await runner`${{ raw: `${escaped} --voice ${shell.escape(edgeVoice)} --rate ${shell.escape(rate)} --volume ${shell.escape(volume)} --text ${shell.escape(normalized)} --write-media ${shell.escape(outputPath)}` }}`.quiet()
      if (tts.exitCode !== 0) {
        logLine("tts.edge_tts.failed", { exitCode: tts.exitCode, stderr: tts.stderr })
        throw new Error(`edge_tts exited with code ${tts.exitCode}`)
      }
      logLine("tts.edge_tts.generated", { outputPath })
      if (config.playback === "remote") {
        const audio = new Uint8Array(await readFile(outputPath))
        await remote.publish(config, audio, "mp3", "audio/mpeg")
      } else {
        await playAudio(shell, outputPath, "mp3")
      }
    } finally {
      try {
        unlinkSync(outputPath)
      } catch {
        // Ignore cleanup failures for temporary audio files.
      }
    }
  }

  if (config.playback === "remote") {
    throw new Error('The say backend plays on the server host and cannot be used with playback: "remote". Use edge_tts or openai_compatible.')
  }

  const sayVoice = voice ?? config.voice
  if (process.platform === "darwin") {
    if (sayVoice) {
      await shell`/usr/bin/say -v ${sayVoice} ${normalized}`.quiet()
      return
    }
    await shell`/usr/bin/say ${normalized}`.quiet()
    return
  }

  const spdSay = await shell`command -v spd-say`.nothrow().quiet()
  if (spdSay.exitCode === 0) {
    await shell`spd-say ${normalized}`.quiet()
    return
  }
  const espeak = await shell`command -v espeak`.nothrow().quiet()
  if (espeak.exitCode === 0) {
    await shell`espeak ${normalized}`.quiet()
    return
  }
  throw new Error("No supported TTS command found. Install `say`, `spd-say`, or `espeak`.")
}

async function summarizeAndSpeak(
  ctx: PluginContext,
  shell: Shell,
  remote: RemotePlaybackManager,
  directory: string,
  text: string,
  sourceModel?: SummaryModel,
  voice?: string,
) {
  let summary: string
  try {
    summary = await summarizeText(ctx, directory, text, sourceModel)
  } catch (error) {
    logLine("summarize.error", serializeUnknown(error))
    summary = fallbackSummaryFromText(text)
    logLine("summarize.fallback", {
      reason: error instanceof Error ? error.message : String(error),
      summary,
    })
  }
  await runTts(shell, remote, summary, voice)
  return summary
}

const TTS_COMMANDS: Array<{ name: string; description: string }> = [
  { name: "tts-mode-summary", description: "Set TTS to speak a summary of each response" },
  { name: "tts-mode-full", description: "Set TTS to speak the full response text" },
  { name: "tts-on", description: "Enable automatic TTS" },
  { name: "tts-off", description: "Disable automatic TTS" },
  { name: "tts-speak", description: "Speak arbitrary text aloud immediately" },
  { name: "tts-repeat", description: "Re-speak the last response in the current session" },
  { name: "tts-uninstall", description: "Remove opencode-tts plugin files and restart opencode" },
]

function recordTextStarted(data: { sessionID: string; assistantMessageID: string }) {
  latestAssistantMessageBySession.set(data.sessionID, { messageID: data.assistantMessageID })
  if (!assistantTextPartsByMessage.has(data.assistantMessageID)) {
    assistantTextPartsByMessage.set(data.assistantMessageID, new Map())
  }
}

function recordTextDelta(data: { assistantMessageID: string; ordinal: number; delta: string }) {
  let parts = assistantTextPartsByMessage.get(data.assistantMessageID)
  if (!parts) {
    parts = new Map()
    assistantTextPartsByMessage.set(data.assistantMessageID, parts)
  }
  parts.set(data.ordinal, (parts.get(data.ordinal) ?? "") + data.delta)
}

function recordTextEnded(data: { assistantMessageID: string; ordinal: number; text: string }) {
  recordTextDelta({ ...data, delta: "" })
  const parts = assistantTextPartsByMessage.get(data.assistantMessageID)
  parts?.set(data.ordinal, data.text)
}

function assistantText(messageID: string) {
  const parts = assistantTextPartsByMessage.get(messageID)
  if (!parts) return ""
  return sanitizeForSpeech(
    [...parts.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, text]) => text)
      .join(""),
  )
}

async function findLatestAssistant(ctx: PluginContext, sessionID: SessionID) {
  try {
    const messages = (await ctx.session.context({ sessionID })) as unknown[]
    for (const message of [...messages].reverse()) {
      if (!message || typeof message !== "object") continue
      const record = message as Record<string, unknown>
      if (record.type !== "assistant") continue
      const text = sanitizeForSpeech(textFromContent(record.content))
      if (!text) continue
      const model = record.model as { providerID?: unknown; id?: unknown } | undefined
      return {
        messageID: String(record.id),
        providerID: typeof model?.providerID === "string" ? model.providerID : undefined,
        modelID: typeof model?.id === "string" ? model.id : undefined,
        text,
      }
    }
  } catch (error) {
    logLine("session.context.error", serializeUnknown(error))
  }
  return undefined
}

async function resolveLatestAssistant(ctx: PluginContext, sessionID: SessionID) {
  const cached = latestAssistantMessageBySession.get(sessionID)
  const cachedText = cached ? assistantText(cached.messageID) : ""
  if (cached && cachedText) {
    if (!cached.providerID || !cached.modelID) {
      const discovered = await findLatestAssistant(ctx, sessionID)
      if (discovered?.messageID === cached.messageID) {
        cached.providerID = discovered.providerID
        cached.modelID = discovered.modelID
      }
    }
    return { message: cached, text: cachedText }
  }

  const discovered = await findLatestAssistant(ctx, sessionID)
  if (!discovered) return undefined
  assistantTextPartsByMessage.set(discovered.messageID, new Map([[0, discovered.text]]))
  const message = {
    messageID: discovered.messageID,
    providerID: discovered.providerID,
    modelID: discovered.modelID,
  }
  latestAssistantMessageBySession.set(sessionID, message)
  return { message, text: discovered.text }
}

async function sessionSourceModel(ctx: PluginContext, sessionID: SessionID): Promise<SummaryModel | undefined> {
  try {
    const session = await ctx.session.get({ sessionID })
    if (!session.model) return undefined
    return { providerID: session.model.providerID, modelID: session.model.id }
  } catch (error) {
    logLine("session.get.error", serializeUnknown(error))
    return undefined
  }
}

async function speakLatest(ctx: PluginContext, shell: Shell, remote: RemotePlaybackManager, sessionID: SessionID) {
  const config = getPluginConfig()
  ttsEnabled = config.enabled !== false
  ttsMode = config.mode ?? "summary"
  if (!ttsEnabled || inFlightSessions.has(sessionID)) return
  inFlightSessions.add(sessionID)
  try {
    const latest = await resolveLatestAssistant(ctx, sessionID)
    if (!latest) {
      logLine("event.session.idle.no-latest-message", { sessionID })
      return
    }
    if (spokenAssistantMessages.has(latest.message.messageID)) return

    const sourceModel = latest.message.providerID && latest.message.modelID
      ? { providerID: latest.message.providerID, modelID: latest.message.modelID }
      : await sessionSourceModel(ctx, sessionID)
    let summary: string
    if (ttsMode === "full") {
      await runTts(shell, remote, latest.text)
      summary = latest.text
    } else {
      summary = await summarizeAndSpeak(ctx, shell, remote, ctx.location.directory, latest.text, sourceModel)
    }
    spokenAssistantMessages.add(latest.message.messageID)
    if (getPluginConfig().debug) console.log(`[opencode-tts] ${summary}`)
    logLine("event.session.idle.spoken", {
      sessionID,
      messageID: latest.message.messageID,
      summary,
    })
  } catch (error) {
    const isQuestionRejected =
      error != null &&
      typeof error === "object" &&
      ("_tag" in error
        ? (error as Record<string, unknown>)._tag === "QuestionRejectedError"
        : error instanceof Error && error.message.includes("QuestionRejectedError"))
    if (!isQuestionRejected && getPluginConfig().debug) {
      console.error("[opencode-tts] failed to summarize and speak", error)
    }
    logLine("event.session.idle.error", {
      sessionID,
      error: error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
    })
  } finally {
    inFlightSessions.delete(sessionID)
  }
}

function isLocalTTSPluginEntry(entry: unknown) {
  if (typeof entry === "string") {
    return entry === "opencode-tts" || entry.includes("opencode-tts")
  }
  if (!entry || typeof entry !== "object") return false
  const plugin = entry as { package?: unknown }
  return typeof plugin.package === "string" && plugin.package.includes("opencode-tts")
}

function removePluginConfigEntries() {
  for (const fileName of ["opencode.json", "opencode.jsonc"]) {
    const configPath = path.join(OPENCODE_DIR, fileName)
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(configPath, "utf8"))) as {
        plugin?: unknown
        plugins?: unknown
      }
      let changed = false
      for (const key of ["plugin", "plugins"] as const) {
        const entries = parsed[key]
        if (!Array.isArray(entries)) continue
        const filtered = entries.filter((entry) => !isLocalTTSPluginEntry(entry))
        if (filtered.length !== entries.length) {
          parsed[key] = filtered
          changed = true
        }
      }
      if (changed) writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8")
    } catch {
      // Best-effort uninstall; the config file may not exist.
    }
  }
}

function uninstallPlugin() {
  const filesToRemove = [
    ...["plugin", "plugins"].flatMap((directory) => [
      path.join(OPENCODE_DIR, directory, "opencode-tts.js"),
      path.join(OPENCODE_DIR, directory, "opencode-tts.js.map"),
      path.join(OPENCODE_DIR, directory, "opencode-tts.jsonc"),
    ]),
    ...["command", "commands"].flatMap((directory) =>
      TTS_COMMANDS.map((command) => path.join(OPENCODE_DIR, directory, `${command.name}.md`)),
    ),
  ]
  for (const file of filesToRemove) {
    try {
      unlinkSync(file)
    } catch {
      // Already gone.
    }
  }
  removePluginConfigEntries()

  const cachePackageJsonPath = path.join(os.homedir(), ".cache", "opencode", "package.json")
  try {
    const pkg = JSON.parse(readFileSync(cachePackageJsonPath, "utf8")) as { dependencies?: Record<string, string> }
    if (pkg.dependencies) {
      delete pkg.dependencies["opencode-tts"]
      writeFileSync(cachePackageJsonPath, JSON.stringify(pkg, null, 2), "utf8")
    }
  } catch {
    // Best-effort cache cleanup.
  }
  console.log("[opencode-tts] Plugin files removed. Reload OpenCode to finish uninstalling.")
}

async function executeTTSCommand(ctx: PluginContext, shell: Shell, remote: RemotePlaybackManager, name: string, input: CommandInvocation) {
  const config = getPluginConfig()
  ttsMode = config.mode ?? "summary"
  ttsEnabled = config.enabled !== false
  const text = input.prompt.text.trim()
  if (name === "tts-mode-summary") {
    ttsMode = "summary"
    savePluginConfig({ mode: "summary" })
    return
  }
  if (name === "tts-mode-full") {
    ttsMode = "full"
    savePluginConfig({ mode: "full" })
    return
  }
  if (name === "tts-on") {
    ttsEnabled = true
    savePluginConfig({ enabled: true })
    return
  }
  if (name === "tts-off") {
    ttsEnabled = false
    savePluginConfig({ enabled: false })
    return
  }
  if (name === "tts-speak") {
    if (!text) throw new Error("Usage: /tts-speak <text>")
    await runTts(shell, remote, text)
    return
  }
  if (name === "tts-repeat") {
    const latest = await resolveLatestAssistant(ctx, input.sessionID)
    if (!latest) throw new Error("No response to repeat.")
    const sourceModel = latest.message.providerID && latest.message.modelID
      ? { providerID: latest.message.providerID, modelID: latest.message.modelID }
      : await sessionSourceModel(ctx, input.sessionID)
    if (ttsMode === "full") await runTts(shell, remote, latest.text)
    else await summarizeAndSpeak(ctx, shell, remote, ctx.location.directory, latest.text, sourceModel)
    return
  }
  if (name === "tts-uninstall") uninstallPlugin()
}

async function consumeEvents(ctx: PluginContext, signal: AbortSignal) {
  const events = ctx.event.subscribe({
    types: [
      "session.text.started",
      "session.text.delta",
      "session.text.ended",
      "session.execution.failed",
      "session.execution.interrupted",
    ],
    signal,
  })
  for await (const event of events) {
    const eventID = "id" in event && typeof event.id === "string" ? event.id : undefined
    if (eventID) {
      if (seenEventIds.has(eventID)) continue
      seenEventIds.add(eventID)
      if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
        const oldest = seenEventIds.values().next().value
        if (oldest) seenEventIds.delete(oldest)
      }
    }
    const eventDirectory = (event as { location?: { directory?: unknown } }).location?.directory
    if (typeof eventDirectory === "string" && path.resolve(eventDirectory) !== path.resolve(ctx.location.directory)) continue
    logLine("event.received", { type: event.type, directory: eventDirectory })
    if (event.type === "session.text.started") recordTextStarted(event.data)
    if (event.type === "session.text.delta") recordTextDelta(event.data)
    if (event.type === "session.text.ended") {
      recordTextEnded(event.data)
      latestAssistantMessageBySession.set(event.data.sessionID, { messageID: event.data.assistantMessageID })
    }
    if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
      const latest = latestAssistantMessageBySession.get(event.data.sessionID)
      if (latest) assistantTextPartsByMessage.delete(latest.messageID)
      latestAssistantMessageBySession.delete(event.data.sessionID)
    }
  }
}

export const OpenCodeTTSPlugin = Plugin.define({
  id: "opencode.tts",
  setup: async (ctx) => {
    setPluginConfig(loadPluginConfigFromDisk())
    const initialConfig = getPluginConfig()
    ttsMode = initialConfig.mode ?? "summary"
    ttsEnabled = initialConfig.enabled !== false
    const shell = createShell(ctx.location.directory)
    const controller = new AbortController()
    const remote = createRemotePlaybackManager()
    if (initialConfig.playback === "remote") {
      try {
        await remote.acquire(initialConfig)
      } catch (error) {
        logLine("remote_playback.start.error", serializeUnknown(error))
      }
    }

    const registrations: Array<{ readonly dispose: () => Promise<void> }> = []
    registrations.push(await ctx.command.transform((editor) => {
      for (const command of TTS_COMMANDS) {
        editor.add({
          name: command.name,
          description: command.description,
          execute: async (input) => {
            try {
              await executeTTSCommand(ctx, shell, remote, command.name, input)
            } catch (error) {
              logLine("command.error", { command: command.name, error: serializeUnknown(error) })
              throw error instanceof Error ? error : new Error(String(error))
            }
          },
        })
      }
    }))

    registrations.push(await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
      await speakLatest(ctx, shell, remote, sessionID)
    }))


    void consumeEvents(ctx, controller.signal).catch((error) => {
      if (!controller.signal.aborted) logLine("event.stream.error", serializeUnknown(error))
    })
    return async () => {
      controller.abort()
      await Promise.all(registrations.map((registration) => registration.dispose()))
      await remote.close()
    }
  },
})

export default OpenCodeTTSPlugin
