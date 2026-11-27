import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { buildSubagentDetail, renderTurnOverviewLines } from "../detail.js";
import { renderActivityLines } from "../ui/detail-lines.js";
import type { SubagentNameRecord } from "../names.js";

test("the expanded view shows the working directory recorded in the worker's session", () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-detail-cwd-"));
  try {
    const record: SubagentNameRecord = {
      name: "Olga",
      agent: "worker",
      task: "Update the client",
      ownerSessionId: "owner",
      sessionDir,
      createdAt: 0,
      forks: {},
    };
    assert.equal(buildSubagentDetail(record).cwd, undefined, "a queued worker has no directory yet");
    fs.writeFileSync(
      path.join(sessionDir, "session.jsonl"),
      `${JSON.stringify({ type: "session", id: "s", cwd: "/srv/client" })}\n`,
    );
    const detail = buildSubagentDetail(record);
    assert.equal(detail.cwd, "/srv/client");
    assert.match(renderTurnOverviewLines(detail, 0, 80).join("\n"), /Working directory: \/srv\/client/);
    assert.match(renderActivityLines(detail, 80).join("\n"), /Working directory: \/srv\/client/);
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
});
