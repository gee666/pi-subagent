import type { SingleResult } from "../types.js";
import { MAX_CAPTURED_STDERR_CHARS } from "./constants.js";

export function appendBoundedStderr(result: SingleResult, text: string): void {
  if (!text) return;
  result.stderr += text;
  if (result.stderr.length <= MAX_CAPTURED_STDERR_CHARS) return;
  const omittedNow = result.stderr.length - MAX_CAPTURED_STDERR_CHARS;
  result.stderr = result.stderr.slice(-MAX_CAPTURED_STDERR_CHARS);
  result.stderrTruncatedChars = (result.stderrTruncatedChars ?? 0) + omittedNow;
}
