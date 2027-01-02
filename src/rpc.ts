import { Rpc } from "@opencode/plugin/rpc"

const configSchema = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    mode: { type: "string", enum: ["summary", "full"] },
    debug: { type: "boolean" },
    backend: { type: "string", enum: ["edge_tts", "openai_compatible", "say"] },
    playback: { type: "string", enum: ["local", "remote"] },
    voice: { type: "string" },
    summaryLength: { type: "string" },
    summaryProvider: { type: "string" },
    summaryModel: { type: "string" },
    openai_compatible: {
      type: "object",
      properties: {
        baseURL: { type: "string" },
        apiKey: { type: "string" },
        model: { type: "string" },
        voice: { type: "string" },
        responseFormat: {
          type: "string",
          enum: ["mp3", "opus", "aac", "flac", "wav", "pcm"],
        },
      },
      additionalProperties: true,
    },
    edge_tts: {
      type: "object",
      properties: {
        command: { type: "array", items: { type: "string" } },
        voice: { type: "string" },
        rate: { type: "string" },
        volume: { type: "string" },
      },
      additionalProperties: true,
    },
  },
  additionalProperties: true,
} as const

const configResponseSchema = {
  type: "object",
  properties: {
    config: configSchema,
  },
  required: ["config"],
  additionalProperties: false,
} as const

export const TtsRpc = Rpc.define({
  id: "opencode-tts",
  methods: {
    ping: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    getConfig: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: configResponseSchema,
    },
    updateConfig: {
      input: {
        type: "object",
        properties: {
          config: configSchema,
        },
        required: ["config"],
        additionalProperties: false,
      },
      output: configResponseSchema,
    },
  },
  events: {
    clip: {
      schema: {
        type: "object",
        properties: {
          seq: { type: "number" },
          url: { type: "string" },
          extension: { type: "string" },
        },
        required: ["seq", "url", "extension"],
        additionalProperties: false,
      },
    },
  },
})
