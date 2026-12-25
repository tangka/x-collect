import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_AGY_TRANSLATION_MODEL = "gemini-helium-low";
const DEFAULT_AGY_TIMEOUT_MS = 180_000;
const INLINE_PROMPT_MAX_BYTES = 180_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

const QUOTA_EXHAUSTED_CODES = new Set([
  "insufficient_quota",
  "usage_limit_reached",
  "usage_limit_exceeded",
  "quota_exceeded",
]);

const QUOTA_EXHAUSTED_PATTERNS = [
  /\byou['’]?ve hit your usage limit\b/i,
  /\busage limit (?:has been )?(?:reached|exceeded)\b/i,
  /\b(?:insufficient_quota|usage_limit_reached|usage_limit_exceeded|quota_exceeded)\b/i,
  /\b(?:exceeded your current quota|quota exceeded|credit balance is too low)\b/i,
  /visit https?:\/\/chatgpt\.com\/settings\/usage\b/i,
];

interface AgyJsonEnvelope {
  status?: unknown;
  response?: unknown;
  error?: unknown;
  structured_output?: unknown;
}

export interface AgyTranslationRunOptions {
  prompt: string;
  outputSchema: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  model?: string;
  binaryPath?: string;
  temporaryRoot?: string;
}

function matchesQuotaText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim();
  return text.length > 0 && QUOTA_EXHAUSTED_PATTERNS.some((pattern) => pattern.test(text));
}

export function isCodexQuotaExhaustedError(error: unknown): boolean {
  if (typeof error === "string") return matchesQuotaText(error);
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const issue = current as Record<string, unknown>;
    if (issue.name === "AbortError" || issue.code === "ABORT_ERR") return false;
    const code = typeof issue.code === "string" ? issue.code.trim().toLowerCase() : "";
    const type = typeof issue.type === "string" ? issue.type.trim().toLowerCase() : "";
    if (QUOTA_EXHAUSTED_CODES.has(code) || QUOTA_EXHAUSTED_CODES.has(type)) return true;
    if (matchesQuotaText(issue.message) || matchesQuotaText(issue.stderr)) return true;
    const nested = issue.error;
    if (nested && typeof nested === "object") {
      const record = nested as Record<string, unknown>;
      const nestedCode = typeof record.code === "string" ? record.code.trim().toLowerCase() : "";
      const nestedType = typeof record.type === "string" ? record.type.trim().toLowerCase() : "";
      if (QUOTA_EXHAUSTED_CODES.has(nestedCode) || QUOTA_EXHAUSTED_CODES.has(nestedType)) return true;
      if (matchesQuotaText(record.message)) return true;
    }
    current = issue.cause;
  }
  return false;
}

export function isAgyTranslationFallbackEnabled(): boolean {
  const flag = process.env.X_COLLECT_FALLBACK_AGY_ENABLED?.trim().toLowerCase();
  return flag !== "0" && flag !== "false" && flag !== "off";
}

export function resolveAgyTranslationModel(override?: string): string {
  return override?.trim()
    || process.env.X_COLLECT_FALLBACK_AGY_MODEL?.trim()
    || DEFAULT_AGY_TRANSLATION_MODEL;
}

export async function resolveAgyBinary(override?: string): Promise<string> {
  const configured = override?.trim() || process.env.X_COLLECT_FALLBACK_AGY_CLI_PATH?.trim();
  const candidates = configured
    ? [resolve(configured)]
    : [
      ...(process.env.HOME ? [join(process.env.HOME, ".local", "bin", "agy")] : []),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ];
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try next installation location.
    }
  }
  throw new Error("Antigravity CLI (agy) binary is unavailable");
}

function parseAgyEnvelope(stdout: string): AgyJsonEnvelope {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("Antigravity CLI returned empty output");
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as AgyJsonEnvelope;
  } catch {
    // Fall back to scanning lines in reverse in case leading diagnostics appeared.
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith("{")) continue;
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as AgyJsonEnvelope;
    } catch {
      // Continue scanning.
    }
  }
  throw new Error("Antigravity CLI returned invalid JSON envelope");
}

function runAgyProcess(
  binary: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; exitSignal: NodeJS.Signals | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("Aborted"), { name: "AbortError" }));
      return;
    }
    const child = spawn(binary, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      try { child.kill("SIGTERM"); } catch { /* Process already exited. */ }
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* Process already exited. */ }
      }, 3_000);
      killTimer.unref();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(stdout, "utf8") < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(stderr, "utf8") < 256 * 1024) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    });
    child.once("close", (exitCode, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        rejectPromise(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("Aborted"), { name: "AbortError" }));
        return;
      }
      resolvePromise({ stdout, stderr, exitCode, exitSignal });
    });
  });
}

export async function runAgyTranslation(options: AgyTranslationRunOptions): Promise<{ finalResponse: string; model: string }> {
  const binary = await resolveAgyBinary(options.binaryPath);
  const model = resolveAgyTranslationModel(options.model);
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs as number) > 0
    ? Number(options.timeoutMs)
    : DEFAULT_AGY_TIMEOUT_MS;
  const printTimeoutSeconds = Math.max(30, Math.ceil(timeoutMs / 1000));
  const directory = await mkdtemp(join(options.temporaryRoot ?? tmpdir(), "x-collect-agy-"));
  await chmod(directory, 0o700);
  try {
    const schemaPath = join(directory, "translation-schema.json");
    await writeFile(schemaPath, JSON.stringify(options.outputSchema), { mode: 0o400, flag: "wx" });
    let promptArg = `${options.prompt}\n\nDo not call any tools, do not read files, and do not access the network.`;
    if (Buffer.byteLength(promptArg, "utf8") > INLINE_PROMPT_MAX_BYTES) {
      const promptPath = join(directory, "input-prompt.txt");
      await writeFile(promptPath, options.prompt, { mode: 0o400, flag: "wx" });
      promptArg = "Read the read-only file input-prompt.txt in the current directory and return the JSON translation output matching the schema. Do not modify files, run commands, or access the network.";
    }
    const args = [
      "--no-server",
      "--disable-slash-commands",
      "--sandbox",
      "--model", model,
      "--output-format", "json",
      "--json-schema", schemaPath,
      "--print-timeout", `${printTimeoutSeconds}s`,
      "-p", promptArg,
    ];
    const execution = await runAgyProcess(binary, args, directory, options.signal);
    let envelope: AgyJsonEnvelope;
    try {
      envelope = parseAgyEnvelope(execution.stdout);
    } catch (parseError) {
      if (execution.exitCode !== 0) {
        const detail = execution.stderr.trim() || `exit code ${execution.exitCode ?? execution.exitSignal ?? "unknown"}`;
        throw new Error(`Antigravity CLI 翻译失败: ${detail.slice(0, 300)}`);
      }
      throw parseError;
    }
    if (envelope.status !== "SUCCESS" || execution.exitCode !== 0) {
      const detail = typeof envelope.error === "string" && envelope.error.trim()
        ? envelope.error.trim()
        : execution.stderr.trim() || `status=${String(envelope.status || execution.exitCode)}`;
      throw new Error(`Antigravity CLI 翻译失败: ${detail.slice(0, 300)}`);
    }
    const finalResponse = envelope.structured_output !== undefined && envelope.structured_output !== null
      ? JSON.stringify(envelope.structured_output)
      : typeof envelope.response === "string"
        ? envelope.response
        : "";
    if (!finalResponse.trim()) {
      throw new Error("Antigravity CLI 翻译返回了空内容");
    }
    return { finalResponse, model };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
