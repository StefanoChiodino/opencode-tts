export type OpenAICompatibleResponseFormat = "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm"

export type OpenAICompatibleTTSConfig = {
  baseURL: string
  apiKey?: string
  model?: string
  voice?: string
  responseFormat?: OpenAICompatibleResponseFormat
}

export type SpeechRequest = {
  model?: string
  input: string
  voice?: string
  response_format: OpenAICompatibleResponseFormat
}

export type SpeechResult = {
  audio: Uint8Array
  contentType: string
  extension: string
}

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "application/ogg": "ogg",
  "audio/aac": "aac",
  "audio/aacp": "aac",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/pcm": "pcm",
  "audio/x-pcm": "pcm",
  "application/pcm": "pcm",
}

export async function requestSpeech(
  text: string,
  voice: string | undefined,
  config: OpenAICompatibleTTSConfig,
  fetcher: typeof fetch = fetch,
): Promise<SpeechResult> {
  if (!config.baseURL) throw new Error("openai_compatible.baseURL is required")

  const baseURL = config.baseURL.trim().replace(/\/+$/, "")
  const responseFormat = config.responseFormat ?? "mp3"
  const body: SpeechRequest = { input: text, response_format: responseFormat }
  const endpoint = baseURL.endsWith("/v1") ? `${baseURL}/audio/speech` : `${baseURL}/v1/audio/speech`

  if (config.model) body.model = config.model
  if (voice) body.voice = voice

  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`

  const response = await fetcher(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => "")
    throw new Error(`OpenAI-compatible TTS request failed: ${response.status}${detail ? ` ${detail}` : ""}`)
  }

  const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  const extension = audioExtension(responseFormat, contentType)
  if (!extension) {
    throw new Error(`Unsupported OpenAI-compatible TTS audio format: ${contentType ?? "unknown"}`)
  }

  return {
    audio: new Uint8Array(await response.arrayBuffer()),
    contentType: contentType ?? "application/octet-stream",
    extension,
  }
}

function audioExtension(responseFormat: OpenAICompatibleResponseFormat, contentType?: string) {
  if (!contentType || contentType === "application/octet-stream") {
    return responseFormat === "opus" ? "ogg" : responseFormat
  }
  return CONTENT_TYPE_EXTENSIONS[contentType]
}
