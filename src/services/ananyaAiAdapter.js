export class AnanyaAiError extends Error {
  constructor(code, message, { retryable = false, status = null } = {}) {
    super(message);
    this.name = "AnanyaAiError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

/** Marks AI reviews in ai_call_logs.provider, so the per-learner limits of reviews and daily picks stay apart. */
export const REVIEW_CALL = " (review)";

/** The JSON object in a model's reply; some add a code fence or a sentence around it. null when there is none. */
export function parseJsonObject(content) {
  const text = String(content ?? "");
  try {
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
}

export async function requestAnanyaCompletion({ config, messages }) {
  if (!config.baseUrl || !config.apiKey || !config.model) {
    throw new AnanyaAiError("AI_NOT_CONFIGURED", "AI configuration is incomplete.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    let response;
    try {
      response = await fetch(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: config.model,
          messages,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new AnanyaAiError("AI_TIMEOUT", "The AI request timed out.", { retryable: true });
      }
      throw new AnanyaAiError("AI_NETWORK_ERROR", "The AI service could not be reached.");
    }

    if (!response.ok) {
      const retryable = response.status >= 500;
      throw new AnanyaAiError(
        retryable ? `AI_HTTP_${response.status}` : "AI_REQUEST_REJECTED",
        "The AI service rejected the request.",
        { retryable, status: response.status },
      );
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new AnanyaAiError("AI_INVALID_RESPONSE", "The AI service returned an invalid response.", { retryable: true });
    }

    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new AnanyaAiError("AI_INVALID_RESPONSE", "The AI service returned an invalid response.", { retryable: true });
    }

    return {
      content,
      inputTokens: Number.isInteger(payload?.usage?.prompt_tokens) ? payload.usage.prompt_tokens : null,
      outputTokens: Number.isInteger(payload?.usage?.completion_tokens) ? payload.usage.completion_tokens : null,
    };
  } finally {
    clearTimeout(timeout);
  }
}
