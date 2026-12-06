/** The only thing the pipeline needs from a language model: prompt in, text out. */
export interface LlmClient {
  complete(prompt: string): Promise<string>;
}

/** Fast, inexpensive default; override with `--model` or `TOOLDAG_MODEL`. See https://ai.google.dev/gemini-api/docs/models */
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

/**
 * JSON Schema for the model's reply. The edge list is wrapped in an object because structured-output
 * documentation only shows object schemas at the top level.
 */
export const EDGE_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    edges: {
      type: "array",
      items: {
        type: "object",
        properties: {
          sourceTool: { type: "string" },
          targetTool: { type: "string" },
          parameter: { type: "string" },
          reason: { type: "string" },
        },
        required: ["sourceTool", "targetTool", "parameter", "reason"],
      },
    },
  },
  required: ["edges"],
} as const;

/** The slice of `GoogleGenAI.models` we use, so tests can pass a stub. */
export interface GeminiModels {
  generateContent(args: {
    model: string;
    contents: string;
    config: { responseMimeType: string; responseJsonSchema: unknown };
  }): Promise<{ text?: string | undefined }>;
}

export function createGeminiClient(options: { model: string; models: GeminiModels }): LlmClient {
  const { model, models } = options;
  return {
    async complete(prompt) {
      const response = await models.generateContent({
        model,
        contents: prompt,
        config: { responseMimeType: "application/json", responseJsonSchema: EDGE_RESPONSE_SCHEMA },
      });
      return response.text ?? "";
    },
  };
}

/** Connect to the Gemini API. The SDK is imported lazily so commands that never call a model don't need it. */
export async function connectGemini(options: { apiKey: string; model: string }): Promise<LlmClient> {
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey: options.apiKey });
  return createGeminiClient({ model: options.model, models: ai.models });
}
