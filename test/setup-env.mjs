// Isolate tests from the machine-wide agent directory and from any Pi delegation
// tree the test runner itself runs in. Test-file processes inherit this setup
// from the runner, which removes the directory on exit.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

if (!process.env.PI_SUBAGENT_TEST_ISOLATED) {
  delete process.env.SHELLFOX_TERMINAL_MARKER;
  process.env.NODE_OPTIONS = [
    process.env.NODE_OPTIONS,
    '--require="' + path.resolve("test/fixtures/worker-streams.cjs") + '"',
  ]
    .filter(Boolean)
    .join(" ");
  for (const key of Object.keys(process.env)) {
    if (/^PI[_-]SUBAGENT[_-]/.test(key)) delete process.env[key];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-agents-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_SUBAGENT_AGENTS_DIR = dir;
  process.env.PI_SUBAGENT_TEST_ISOLATED = "1";
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
