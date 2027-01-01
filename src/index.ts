import type { Plugin } from "@opencode-ai/plugin"
import type { AssistantMessage, Message, Part } from "@opencode-ai/sdk"
import os from "node:os"
import path from "node:path"
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { requestSpeech } from "./openai-compatible.js"
import { stripJsonComments } from "./config.js"

type SummaryModel = {
  providerID: string
  modelID: string
}

type ProviderOptions = {
  baseURL?: string
  apiKey?: string
}

type OpenCodeConfig = {
  model?: string
  small_model?: string
  provider?: Record<string, { options?: ProviderOptions }>
}

type MaybeData<T> = T | { data: T }

type TTSPluginConfig = {
  enabled?: boolean
  mode?: "full" | "summary"
  debug?: boolean
  backend?: "edge_tts" | "openai_compatible" | "say"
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
const latestAssistantMessageBySession = new Map<string, { messageID: string; providerID?: string; modelID?: string }>()
const assistantTextByMessage = new Map<string, string>()

let ttsMode: "full" | "summary" = "summary"
let ttsEnabled = true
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
let currentPluginConfig: TTSPluginConfig = {}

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

function unwrapData<T>(value: MaybeData<T>): T {
  if (value && typeof value === "object" && "data" in value) return value.data
  return value as T
}

function logLine(message: string, extra?: unknown) {
  try {
    const config = getPluginConfig()
    if (!config.debug) return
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
  if (Object.keys(currentPluginConfig).length === 0) {
    currentPluginConfig = loadPluginConfigFromDisk()
  }
  return currentPluginConfig
}

async function findPython(shell: Parameters<Plugin>[0]["$"]): Promise<string | undefined> {
  for (const candidate of ["python3", "python"]) {
    const check = await shell`${candidate} --version`.nothrow().quiet()
    if (check.exitCode === 0) return candidate
  }
  return undefined
}

async function ensureEdgeTts(shell: Parameters<Plugin>[0]["$"]): Promise<void> {
  // Already installed in our venv?
  const venvCheck = await shell`${VENV_PYTHON} -c "import edge_tts"`.nothrow().quiet()
  if (venvCheck.exitCode === 0) return

  logLine("edge_tts.install.start", { venvDir: VENV_DIR })

  const python = await findPython(shell)
  if (!python) {
    logLine("edge_tts.install.no-python")
    return
  }

  // Create venv if it doesn't exist yet
  const venvSetup = await shell`${python} -m venv ${VENV_DIR}`.nothrow().quiet()
  if (venvSetup.exitCode !== 0) {
    logLine("edge_tts.install.venv-failed", { stderr: venvSetup.stderr.toString() })
    return
  }

  // Install edge-tts into the venv
  const install = await shell`${VENV_PYTHON} -m pip install --quiet edge-tts`.nothrow().quiet()
  if (install.exitCode !== 0) {
    logLine("edge_tts.install.pip-failed", { stderr: install.stderr.toString() })
    return
  }

  logLine("edge_tts.install.success")
}

async function resolveEdgeTtsCommand(shell: Parameters<Plugin>[0]["$"], configured?: string[]) {
  if (configured?.length) return configured

  // Auto-install into our managed venv if needed
  await ensureEdgeTts(shell)

  // Prefer our managed venv
  const venvCheck = await shell`${VENV_PYTHON} -c "import edge_tts"`.nothrow().quiet()
  if (venvCheck.exitCode === 0) return VENV_EDGE_TTS_COMMAND

  // Fall back to whatever is on PATH
  const binary = await shell`command -v edge-tts`.nothrow().quiet()
  if (binary.exitCode === 0) return DEFAULT_EDGE_TTS_COMMAND

  const pythonModule = await shell`python3 -c "import edge_tts"`.nothrow().quiet()
  if (pythonModule.exitCode === 0) return ["python3", "-m", "edge_tts"]

  return DEFAULT_EDGE_TTS_COMMAND
}

function getTextParts(parts: Part[]) {
  return parts
    .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text")
    .filter((part) => !part.ignored)
    .map((part) => part.text)
}

function extractPromptParts(value: unknown): Part[] {
  if (!value || typeof value !== "object") return []

  const record = value as Record<string, unknown>
  if (Array.isArray(record.parts)) return record.parts as Part[]
  if (record.data && typeof record.data === "object") {
    const nested = record.data as Record<string, unknown>
    if (Array.isArray(nested.parts)) return nested.parts as Part[]
  }
  return []
}

function describeResponseShape(value: unknown) {
  if (!value || typeof value !== "object") return { type: typeof value }
  const record = value as Record<string, unknown>
  return {
    keys: Object.keys(record),
    dataKeys:
      record.data && typeof record.data === "object" && !Array.isArray(record.data)
        ? Object.keys(record.data as Record<string, unknown>)
        : undefined,
    hasParts: Array.isArray(record.parts),
    hasDataParts:
      !!record.data && typeof record.data === "object" && Array.isArray((record.data as Record<string, unknown>).parts),
  }
}

function serializeUnknown(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    }
  }

  if (!value || typeof value !== "object") return value

  const record = value as Record<string, unknown>
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (key === "request") continue
    if (key === "response" && entry && typeof entry === "object") {
      const response = entry as Response
      output.response = {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        url: response.url,
      }
      continue
    }
    output[key] = entry
  }
  return output
}

function fallbackSummaryFromText(text: string) {
  const normalized = sanitizeForSpeech(text)
  return normalized.split(/\s+/).slice(0, 40).join(" ")
}

function parseModel(model: string): SummaryModel {
  const [providerID, ...rest] = model.split("/")
  return {
    providerID,
    modelID: rest.join("/"),
  }
}

async function resolveSummaryModel(
  client: Parameters<Plugin>[0]["client"],
  directory: string,
  source?: SummaryModel,
): Promise<SummaryModel | undefined> {
  const pluginConfig = getPluginConfig()
  if (pluginConfig.summaryProvider && pluginConfig.summaryModel) {
    return {
      providerID: pluginConfig.summaryProvider,
      modelID: pluginConfig.summaryModel,
    }
  }

  const config = await legacyConfigGet(client, directory)
    .then((result) => unwrapData(result as MaybeData<OpenCodeConfig>))
    .catch(() => undefined)

  if (config?.small_model) return parseModel(config.small_model)
  if (config?.model) return parseModel(config.model)

  const providerID = source?.providerID
  const modelID = source?.modelID
  if (!providerID || !modelID) return undefined
  return { providerID, modelID }
}

async function legacyConfigGet(client: Parameters<Plugin>[0]["client"], directory: string) {
  return client.config.get({
    query: { directory },
    throwOnError: false,
  } as any)
}


async function summarizeText(
  client: Parameters<Plugin>[0]["client"],
  directory: string,
  inputText: string,
  sourceModel?: SummaryModel,
) {
  logLine("summarize.start", { directory, inputLength: inputText.length, sourceModel })

  const summaryModel = await resolveSummaryModel(client, directory, sourceModel)
  logLine("summarize.model", { summaryModel })
  if (!summaryModel) throw new Error("no model available for summarization")

  const config = await legacyConfigGet(client, directory)
    .then((result) => unwrapData(result as MaybeData<OpenCodeConfig>))
    .catch(() => undefined)

  const providerOptions = config?.provider?.[summaryModel.providerID]?.options
  const baseURL = providerOptions?.baseURL
  const apiKey = providerOptions?.apiKey ?? "local"
  if (!baseURL) throw new Error(`no baseURL found for provider ${summaryModel.providerID}`)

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

  logLine("summarize.direct.request", { baseURL, modelID: summaryModel.modelID })
  const response = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: summaryModel.modelID,
      messages: [
        { role: "system", content: "You are a compression model. Reply with plain text only." },
        { role: "user", content: summaryPrompt },
      ],
      max_tokens: 200,
      stream: false,
    }),
  })

  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(`summarization request failed: ${response.status} ${body}`)
  }

  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
  const summary = sanitizeForSpeech(json.choices?.[0]?.message?.content ?? "")
  logLine("summarize.response.text", { summary })
  if (!summary) throw new Error("summary model returned no text")
  logLine("summarize.success", { summary })
  return summary
}

async function playAudio(shell: Parameters<Plugin>[0]["$"], outputPath: string, extension?: string) {
  if (process.platform === "darwin" && extension !== "pcm") {
    await shell`/usr/bin/afplay ${outputPath}`.quiet()
    logLine("tts.playback.afplay.success", { outputPath })
    return
  }

  const ffplay = await shell`which ffplay`.nothrow().quiet()
  if (ffplay.exitCode === 0) {
    if (extension === "pcm") {
      await shell`ffplay -nodisp -autoexit -loglevel quiet -f s16le -ar 24000 -ac 1 ${outputPath}`.quiet()
    } else {
      await shell`ffplay -nodisp -autoexit -loglevel quiet ${outputPath}`.quiet()
    }
    return
  }

  const mpg123 = await shell`which mpg123`.nothrow().quiet()
  if (mpg123.exitCode === 0 && extension !== "pcm") {
    await shell`mpg123 -q ${outputPath}`.quiet()
    return
  }

  throw new Error(`No audio player found for ${extension ?? "audio"} output. Install ffplay${extension === "pcm" || !extension ? " or mpg123" : ""}.`)
}

async function runTts(
  shell: Parameters<Plugin>[0]["$"],
  text: string,
  voice?: string,
) {
  const normalized = sanitizeForSpeech(text)
  if (!normalized) return

  const config = getPluginConfig()

  const backend = config.backend ?? "edge_tts"

  if (backend === "openai_compatible") {
    const endpoint = config.openai_compatible
    if (!endpoint?.baseURL) {
      throw new Error("Set openai_compatible.baseURL when using the openai_compatible backend")
    }

    const result = await requestSpeech(normalized, voice ?? endpoint.voice ?? config.voice, { ...endpoint, baseURL: endpoint.baseURL })
    const outputPath = path.join(
      os.tmpdir(),
      `opencode-tts-${Date.now()}-${Math.random().toString(36).slice(2)}.${result.extension}`,
    )

    try {
      await writeFile(outputPath, result.audio)
      logLine("tts.openai_compatible.generated", {
        baseURL: endpoint.baseURL,
        contentType: result.contentType,
        outputPath,
      })
      await playAudio(shell, outputPath, result.extension)
    } finally {
      try {
        unlinkSync(outputPath)
      } catch {
        // Ignore cleanup failures for temp audio files.
      }
    }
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
        logLine("tts.edge_tts.failed", { exitCode: tts.exitCode, stderr: tts.stderr.toString() })
        throw new Error(`edge_tts exited with code ${tts.exitCode}`)
      }
      logLine("tts.edge_tts.generated", { outputPath })

      if (process.platform === "darwin") {
        await shell`/usr/bin/afplay ${outputPath}`.quiet()
        logLine("tts.playback.afplay.success", { outputPath })
        return
      }

      const ffplay = await shell`command -v ffplay`.nothrow().quiet()
      if (ffplay.exitCode === 0) {
        await shell`ffplay -nodisp -autoexit -loglevel quiet ${outputPath}`.quiet()
        return
      }

      const mpg123 = await shell`command -v mpg123`.nothrow().quiet()
      if (mpg123.exitCode === 0) {
        await shell`mpg123 -q ${outputPath}`.quiet()
        return
      }

      throw new Error("No audio player found for edge_tts output. Install `afplay`, `ffplay`, or `mpg123`.")
    } finally {
      try {
        unlinkSync(outputPath)
      } catch {
        // Ignore cleanup failures for temp audio files.
      }
    }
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
  input: Parameters<Plugin>[0],
  text: string,
  sourceModel?: SummaryModel,
  voice?: string,
) {
  let summary: string
  try {
    summary = await summarizeText(input.client, input.directory, text, sourceModel)
  } catch (error) {
    logLine("summarize.error", serializeUnknown(error))
    summary = fallbackSummaryFromText(text)
    logLine("summarize.fallback", {
      reason: error instanceof Error ? error.message : String(error),
      summary,
    })
  }
  await runTts(input.$, summary, voice)
  return summary
}

const TTS_COMMANDS: Array<{ name: string; description: string; template: string }> = [
  { name: "tts-mode-summary", description: "Set TTS to speak a summary of each response", template: "TTS mode set to summary." },
  { name: "tts-mode-full", description: "Set TTS to speak the full response text", template: "TTS mode set to full." },
  { name: "tts-on", description: "Enable automatic TTS", template: "TTS enabled." },
  { name: "tts-off", description: "Disable automatic TTS", template: "TTS disabled." },
  { name: "tts-speak", description: "Speak arbitrary text aloud immediately", template: "$ARGUMENTS" },
  { name: "tts-repeat", description: "Re-speak the last response in the current session", template: "Repeat last TTS message." },
  { name: "tts-uninstall", description: "Remove opencode-tts plugin files and restart opencode", template: "Uninstalling opencode-tts..." },
]

export const OpenCodeTTSPlugin: Plugin = async (pluginInput) => {
  setPluginConfig(loadPluginConfigFromDisk())
  const initialConfig = getPluginConfig()
  ttsMode = initialConfig.mode ?? "summary"
  ttsEnabled = initialConfig.enabled !== false

  return {
    event: async ({ event }) => {
      logLine("event.received", { type: event.type })

      if (event.type === "message.updated") {
        const info = event.properties.info as Message
        if (info.role === "assistant") {
          latestAssistantMessageBySession.set(info.sessionID, {
            messageID: info.id,
            providerID: info.providerID,
            modelID: info.modelID,
          })
          logLine("message.updated.assistant", { sessionID: info.sessionID, messageID: info.id })
        }
      }

      if (event.type === "message.part.updated") {
        const part = event.properties.part
        if (part.type === "text") {
          assistantTextByMessage.set(part.messageID, sanitizeForSpeech(part.text))
          logLine("message.part.updated.text", { messageID: part.messageID, length: part.text.length })
        }
      }

      if (event.type !== "session.idle") return

      const sessionID = event.properties.sessionID
      logLine("event.session.idle", { sessionID, inputDirectory: pluginInput.directory })
      if (inFlightSessions.has(sessionID)) return

      inFlightSessions.add(sessionID)

      try {
        const latest = latestAssistantMessageBySession.get(sessionID)
        if (!latest) {
          logLine("event.session.idle.no-latest-message", { sessionID })
          return
        }
        if (spokenAssistantMessages.has(latest.messageID)) return

        const text = sanitizeForSpeech(assistantTextByMessage.get(latest.messageID) ?? "")
        logLine("event.session.idle.cached-text", { sessionID, messageID: latest.messageID, textLength: text.length })
        if (!text) return

        const sourceModel = latest.providerID && latest.modelID
          ? { providerID: latest.providerID, modelID: latest.modelID }
          : undefined

        if (!ttsEnabled) return

        let summary: string
        if (ttsMode === "full") {
          await runTts(pluginInput.$, text)
          summary = text
        } else {
          summary = await summarizeAndSpeak(pluginInput, text, sourceModel)
        }
        spokenAssistantMessages.add(latest.messageID)

        if (getPluginConfig().debug) {
          console.log(`[opencode-tts] ${summary}`)
        }
        logLine("event.session.idle.spoken", { sessionID, messageID: latest.messageID, summary })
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
    },
    config: async (input) => {
      if (!input.command) input.command = {}
      for (const cmd of TTS_COMMANDS) {
        input.command[cmd.name] = { description: cmd.description, template: cmd.template }
      }
    },
    "command.execute.before": async (cmdInput) => {
      if (!cmdInput.command.startsWith("tts-")) return

      if (cmdInput.command === "tts-mode-summary") {
        ttsMode = "summary"
        savePluginConfig({ mode: "summary" })
        throw new Error("Command handled by TTS plugin")
      }

      if (cmdInput.command === "tts-mode-full") {
        ttsMode = "full"
        savePluginConfig({ mode: "full" })
        throw new Error("Command handled by TTS plugin")
      }

      if (cmdInput.command === "tts-on") {
        ttsEnabled = true
        savePluginConfig({ enabled: true })
        throw new Error("Command handled by TTS plugin")
      }

      if (cmdInput.command === "tts-off") {
        ttsEnabled = false
        savePluginConfig({ enabled: false })
        throw new Error("Command handled by TTS plugin")
      }

      if (cmdInput.command === "tts-speak") {
        const text = cmdInput.arguments.trim()
        if (text) {
          runTts(pluginInput.$, text).catch((err) => {
            logLine("tts-speak.error", serializeUnknown(err))
          })
        }
        throw new Error("Command handled by TTS plugin")
      }

      if (cmdInput.command === "tts-repeat") {
        const latest = latestAssistantMessageBySession.get(cmdInput.sessionID)
        if (latest) {
          const text = assistantTextByMessage.get(latest.messageID)
          if (text) {
            const sourceModel = latest.providerID && latest.modelID
              ? { providerID: latest.providerID, modelID: latest.modelID }
              : undefined
            const speak = ttsMode === "full"
              ? runTts(pluginInput.$, text)
              : summarizeAndSpeak(pluginInput, text, sourceModel)
            speak.catch((err) => logLine("tts-repeat.error", serializeUnknown(err)))
          }
        }
        throw new Error("Command handled by TTS plugin")
      }

      if (cmdInput.command === "tts-uninstall") {
        const pluginDir = path.join(OPENCODE_DIR, "plugin")
        const commandDir = path.join(OPENCODE_DIR, "command")
        const filesToRemove = [
          path.join(pluginDir, "opencode-tts.js"),
          path.join(pluginDir, "opencode-tts.js.map"),
          path.join(pluginDir, "opencode-tts.jsonc"),
          ...TTS_COMMANDS.map((cmd) => path.join(commandDir, `${cmd.name}.md`)),
        ]
        for (const f of filesToRemove) {
          try { unlinkSync(f) } catch { /* already gone */ }
        }

        // Remove plugin entry from opencode.json
        const opencodeJsonPath = path.join(OPENCODE_DIR, "opencode.json")
        try {
          const raw = readFileSync(opencodeJsonPath, "utf8")
          const parsed = JSON.parse(stripJsonComments(raw)) as { plugin?: string[] }
          if (Array.isArray(parsed.plugin)) {
            parsed.plugin = parsed.plugin.filter(
              (p) => !p.includes("opencode-tts") && !/file:\/\/[^"']*opencode-tts/.test(p),
            )
          }
          writeFileSync(opencodeJsonPath, JSON.stringify(parsed, null, 2), "utf8")
        } catch { /* best effort */ }

        // Remove from opencode plugin cache
        const cachePackageJsonPath = path.join(os.homedir(), ".cache", "opencode", "package.json")
        try {
          const raw = readFileSync(cachePackageJsonPath, "utf8")
          const pkg = JSON.parse(raw) as { dependencies?: Record<string, string> }
          if (pkg.dependencies) {
            delete pkg.dependencies["opencode-tts"]
            writeFileSync(cachePackageJsonPath, JSON.stringify(pkg, null, 2), "utf8")
          }
        } catch { /* best effort */ }

        console.log("[opencode-tts] Plugin files removed. Please restart opencode.")
        throw new Error("Command handled by TTS plugin")
      }
    },
  }
}

export default OpenCodeTTSPlugin
