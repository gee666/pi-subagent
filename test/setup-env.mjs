// Keep test main agents out of the real machine-wide agent directory.
// Test-file processes inherit the directory created by the runner, which removes it on exit.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

if (!process.env.PI_SUBAGENT_AGENTS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-agents-"));
  process.env.PI_SUBAGENT_AGENTS_DIR = dir;
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
