import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { executeParallelSubprocess } from "../runner/parallel.js";
import type { DetailsFactory } from "../runner/options.js";
import { buildSubagentDetails } from "../types.js";
import { createIntelligenceSchemas, validatePreparedArguments } from "../extension/schemas.js";
import { resolveTaskCwd } from "../extension/task-cwd.js";
import { sameTasks } from "../resume.js";

const agent = { name: "worker", description: "test", systemPrompt: "", source: "builtin" as const, filePath: "" };
// Replies with the directory the child process was started in.
const childCode = `
  let buffer = "";
  const emit = event => console.log(JSON.stringify(event));
  process.stdin.on("data", chunk => {
    buffer += chunk.toString();
    const lines = buffer.split("\\n"); buffer = lines.pop() || "";
    for (const line of lines) {
      const command = JSON.parse(line);
      emit({type:"response", command:"prompt", id:command.id, success:true});
      emit({type:"message_end", message:{role:"assistant", content:[{type:"text", text:process.cwd()}], stopReason:"stop"}});
      emit({type:"agent_settled"});
    }
  });
`;
const settings = {
  PI_SUBAGENT_PI_COMMAND: process.execPath,
  PI_SUBAGENT_PI_ARGS_PREFIX: JSON.stringify(["-e", childCode, "--"]),
};
const details: DetailsFactory = (results) => buildSubagentDetails("parallel", "spawn", null, results);

test("resolveTaskCwd resolves relative and home paths and rejects non-directories", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cwd-"));
  try {
    fs.mkdirSync(path.join(base, "other"));
    fs.writeFileSync(path.join(base, "file.txt"), "");
    assert.equal(resolveTaskCwd(base, undefined, 0), undefined);
    assert.equal(resolveTaskCwd(base, ".", 0), undefined, "the caller's own directory needs no override");
    assert.equal(resolveTaskCwd(base, "other", 0), path.join(base, "other"));
    assert.equal(resolveTaskCwd(base, "~", 0), os.homedir() === base ? undefined : os.homedir());
    assert.throws(() => resolveTaskCwd(base, "file.txt", 2), /tasks\[2\]\.cwd is not a directory/);
    assert.throws(() => resolveTaskCwd(base, "missing", 0), /No slots were reserved/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("only main-agent launch schemas accept a task cwd", () => {
  const task = { agent: "worker", task: "work", max_subagents_allowed: 0, cwd: "/tmp" };
  const main = createIntelligenceSchemas([], undefined, true, true).subagents;
  assert.deepEqual(validatePreparedArguments(main, { tasks: [task] }).tasks[0].cwd, "/tmp");
  const nested = createIntelligenceSchemas([], undefined, true, false).subagents;
  assert.throws(() => validatePreparedArguments(nested, { tasks: [task] }), /cwd/);
});

test("a task cwd starts its worker in that directory while siblings keep the default", { timeout: 10000 }, async () => {
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cwd-")));
  try {
    const result = await executeParallelSubprocess(
      [
        { agent: "worker", task: "elsewhere", cwd: other },
        { agent: "worker", task: "here" },
      ],
      [agent],
      process.cwd(),
      0,
      3,
      [],
      false,
      undefined,
      undefined,
      details,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { settings },
    );
    assert.deepEqual(
      result.details.results.map((item) => item.finalOutput),
      [other, process.cwd()],
    );
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("crash recovery matches a launch only with the same task cwd", () => {
  const base = { agent: "worker", task: "work", max_subagents_allowed: 0 };
  assert.equal(sameTasks([{ ...base, cwd: "../client" }], [{ ...base, cwd: "../client" }]), true);
  assert.equal(sameTasks([{ ...base, cwd: "../client" }], [base]), false);
});
