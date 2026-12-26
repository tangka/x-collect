import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import {
  isAgyTranslationFallbackEnabled,
  isCodexQuotaExhaustedError,
  resolveAgyTranslationModel,
  runAgyTranslation,
} from "./agy-translator";

type TranslationThread = {
  run(
    input: string,
    options: { outputSchema: unknown; signal: AbortSignal },
  ): Promise<{ finalResponse: string }>;
};

type TranslationCodex = {
  startThread(options: Record<string, unknown>): TranslationThread;
};

export interface CodexTranslationOptions {
  codex?: TranslationCodex;
  fallbackTranslator?: (input: {
    prompt: string;
    outputSchema: unknown;
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<{ finalResponse: string; model?: string }>;
  model?: string;
  fallbackModel?: string;
  targetLang?: string;
  timeoutMs?: number;
  workingDirectory?: string;
}

const LANG_NAMES: Record<string, string> = {
  zh: "Chinese",
  ja: "Japanese",
  ko: "Korean",
  fr: "French",
  de: "German",
  es: "Spanish",
  pt: "Portuguese",
  ru: "Russian",
  ar: "Arabic",
};

const DEFAULT_TIMEOUT_MS = 600_000;
export const DEFAULT_CODEX_TRANSLATION_MODEL = "gpt-5.6-luna";

function positiveInteger(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function translationOutputSchema(paragraphCount: number): unknown {
  return {
    type: "object",
    additionalProperties: false,
    required: ["translations"],
    properties: {
      translations: {
        type: "array",
        minItems: paragraphCount,
        maxItems: paragraphCount,
        items: { type: "string", minLength: 1 },
      },
    },
  };
}

export function buildTranslationPrompt(paragraphs: string[], targetLang = "zh"): string {
  const targetName = LANG_NAMES[targetLang] ?? targetLang;
  return [
    `Translate every input paragraph into ${targetName}.`,
    "Return one translation for each input paragraph in the same order.",
    "Preserve meaning, URLs, @handles, product names, code, numbers, and paragraph boundaries.",
    "Leave established technical terms such as Codex, ChatGPT, token, API, and model names unchanged when appropriate.",
    "Do not summarize, omit text, add commentary, or use tools.",
    "Input paragraphs:",
    JSON.stringify(paragraphs),
  ].join("\n");
}

function validateTranslations(value: unknown, expectedCount: number): string[] {
  const translations = (value as { translations?: unknown })?.translations;
  if (!Array.isArray(translations) || translations.length !== expectedCount) {
    throw new Error(`Codex SDK 翻译段数不匹配: ${Array.isArray(translations) ? translations.length : 0}/${expectedCount}`);
  }
  if (!translations.every(item => typeof item === "string" && item.trim().length > 0)) {
    throw new Error("Codex SDK 翻译包含空段落");
  }
  return translations.map(item => item.trim());
}

// The radar translation lane supplies its own grant adapter. Standalone
// collectors have no default credential, SDK key or cross-repo dependency.
async function translateWithGrant(prompt: string, outputSchema: unknown, count: number,
  signal: AbortSignal, remainingMs: number): Promise<string[] | null> {
  const modulePath = process.env.X_COLLECT_OPENAI_GRANT_MODULE;
  if (!modulePath || !isAbsolute(modulePath) || !process.env.RADAR_OPENAI_GRANT_FILE) return null;
  try {
    const { runGrantTurn } = await import(/* webpackIgnore: true */ pathToFileURL(modulePath).href);
    const result = await runGrantTurn({ input: prompt, outputSchema, signal, remainingMs });
    signal.throwIfAborted();
    if (!result) return null;
    const translated = validateTranslations(JSON.parse(result.finalResponse), count);
    console.log(`[codex-translator:fallback] translation completed via OpenAI Responses API (${result.model})`);
    return translated;
  } catch {
    signal.throwIfAborted();
    console.warn("[codex-translator:fallback] grant adapter or translation unavailable");
    return null;
  }
}

export async function translateWithCodex(
  paragraphs: string[],
  options: CodexTranslationOptions = {},
): Promise<string[]> {
  if (paragraphs.length === 0) return [];
  if (!paragraphs.every(paragraph => typeof paragraph === "string" && paragraph.trim().length > 0)) {
    throw new Error("Codex SDK 翻译输入包含空段落");
  }

  let codex = options.codex;
  if (!codex) {
    // Keep the ESM-only SDK as a runtime import when ncc emits the CommonJS collector bundle.
    const { Codex } = await import(/* webpackIgnore: true */ "@openai/codex-sdk");
    codex = new Codex({
      codexPathOverride: process.env.X_COLLECT_CODEX_CLI_PATH?.trim() || undefined,
    });
  }

  const model = options.model?.trim()
    || process.env.X_COLLECT_CODEX_MODEL?.trim()
    || DEFAULT_CODEX_TRANSLATION_MODEL;
  const threadOptions: Record<string, unknown> = {
    workingDirectory: options.workingDirectory ?? process.cwd(),
    sandboxMode: "read-only",
    approvalPolicy: "never",
    networkAccessEnabled: false,
    webSearchMode: "disabled",
    skipGitRepoCheck: true,
    modelReasoningEffort: "low",
    model,
  };

  const startedAt = Date.now();
  const prompt = buildTranslationPrompt(paragraphs, options.targetLang);
  const outputSchema = translationOutputSchema(paragraphs.length);
  const timeoutMs = positiveInteger(
    options.timeoutMs ?? process.env.X_COLLECT_CODEX_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
  );
  const abortController = new AbortController();
  const timeoutError = new Error(`Codex SDK 翻译超时 (${timeoutMs}ms)`);
  const timeout = setTimeout(() => abortController.abort(timeoutError), timeoutMs);
  timeout.unref();

  try {
    let finalResponse: string;
    try {
      const turn = await codex.startThread(threadOptions).run(
        prompt,
        { outputSchema, signal: abortController.signal },
      );
      finalResponse = turn.finalResponse;
    } catch (primaryError) {
      if (abortController.signal.aborted) throw timeoutError;
      if (!isCodexQuotaExhaustedError(primaryError)) throw primaryError;
      const signal = abortController.signal;
      const remainingMs = () => timeoutMs - (Date.now() - startedAt);
      let cause = primaryError;
      if (options.fallbackTranslator || isAgyTranslationFallbackEnabled()) {
        const budget = remainingMs();
        if (budget <= 0) throw timeoutError;
        const fallbackModel = resolveAgyTranslationModel(options.fallbackModel);
        console.warn(`[codex-translator:fallback] Codex quota exhausted; retrying translation with Antigravity CLI (${fallbackModel})`);
        try {
          const request = { prompt, outputSchema, signal, timeoutMs: budget };
          const result = options.fallbackTranslator
            ? await options.fallbackTranslator(request)
            : await runAgyTranslation({ ...request, model: fallbackModel });
          signal.throwIfAborted();
          const translated = validateTranslations(JSON.parse(result.finalResponse), paragraphs.length);
          console.log(`[codex-translator:fallback] translation completed via Antigravity CLI (${result.model || fallbackModel})`);
          return translated;
        } catch (error) {
          signal.throwIfAborted();
          cause = error;
        }
      }
      if (remainingMs() <= 0) throw timeoutError;
      const grant = await translateWithGrant(prompt, outputSchema, paragraphs.length, signal, remainingMs());
      if (grant) return grant;
      throw cause;
    }
    return validateTranslations(JSON.parse(finalResponse), paragraphs.length);
  } catch (error) {
    if (abortController.signal.aborted) throw timeoutError;
    if (error instanceof SyntaxError) throw new Error("Codex SDK 翻译返回了无效 JSON");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
