import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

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
  codexPath?: string;
  model?: string;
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

const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_CODEX_TRANSLATION_MODEL = "gpt-5.6-luna";

function resolveCodexPath(explicitPath?: string): string {
  const configured = explicitPath ?? process.env.X_COLLECT_CODEX_PATH;
  if (configured) return configured;

  const localCli = path.join(process.cwd(), "node_modules", ".bin", "codex");
  if (fs.existsSync(localCli)) return localCli;

  try {
    const discovered = execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
    if (discovered) return discovered;
  } catch { /* handled below */ }
  throw new Error("找不到 Codex CLI；请先安装依赖或配置 X_COLLECT_CODEX_PATH");
}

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
    throw new Error(`Codex 翻译段数不匹配: ${Array.isArray(translations) ? translations.length : 0}/${expectedCount}`);
  }
  if (!translations.every(item => typeof item === "string" && item.trim().length > 0)) {
    throw new Error("Codex 翻译包含空段落");
  }
  return translations.map(item => item.trim());
}

export async function translateWithCodex(
  paragraphs: string[],
  options: CodexTranslationOptions = {},
): Promise<string[]> {
  if (paragraphs.length === 0) return [];
  if (!paragraphs.every(paragraph => typeof paragraph === "string" && paragraph.trim().length > 0)) {
    throw new Error("Codex 翻译输入包含空段落");
  }

  let codex = options.codex;
  if (!codex) {
    const { Codex } = await import("@openai/codex-sdk");
    codex = new Codex({ codexPathOverride: resolveCodexPath(options.codexPath) });
  }

  const threadOptions: Record<string, unknown> = {
    workingDirectory: options.workingDirectory ?? process.cwd(),
    sandboxMode: "read-only",
    approvalPolicy: "never",
    networkAccessEnabled: false,
    webSearchMode: "disabled",
    skipGitRepoCheck: true,
    modelReasoningEffort: "low",
  };
  const model = options.model?.trim()
    || process.env.X_COLLECT_CODEX_MODEL?.trim()
    || DEFAULT_CODEX_TRANSLATION_MODEL;
  threadOptions.model = model;

  const timeoutMs = positiveInteger(
    options.timeoutMs ?? process.env.X_COLLECT_CODEX_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
  );
  const abortController = new AbortController();
  const timeoutError = new Error(`Codex 翻译超时 (${timeoutMs}ms)`);
  const timeout = setTimeout(() => abortController.abort(timeoutError), timeoutMs);
  timeout.unref();

  try {
    const turn = await codex.startThread(threadOptions).run(
      buildTranslationPrompt(paragraphs, options.targetLang),
      {
        outputSchema: translationOutputSchema(paragraphs.length),
        signal: abortController.signal,
      },
    );
    return validateTranslations(JSON.parse(turn.finalResponse), paragraphs.length);
  } catch (error) {
    if (abortController.signal.aborted) throw timeoutError;
    if (error instanceof SyntaxError) throw new Error("Codex 翻译返回了无效 JSON");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
