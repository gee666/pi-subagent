import assert from "node:assert/strict";
import * as fs from "node:fs";
import { resolve, join } from "node:path";
import test from "node:test";
import { publishRevision, readRevision } from "../storage/revision.js";

test("immutable ledger publications preserve the first writer, including directory-backed UNC revisions", (t) => {
  const dir = fs.mkdtempSync(resolve("tmp/revision-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(publishRevision(dir, 0, { limit: 1 }), true);
  assert.equal(publishRevision(dir, 0, { limit: 2 }), false);
  assert.deepEqual(readRevision(dir, 0), { limit: 1 });
  const folder = join(dir, "state-1.json");
  fs.mkdirSync(folder);
  fs.writeFileSync(join(folder, "state"), JSON.stringify({ limit: 3 }));
  assert.deepEqual(readRevision(dir, 1), { limit: 3 });
  assert.equal(publishRevision(dir, 1, { limit: 4 }), false);
  assert.deepEqual(readRevision(dir, 1), { limit: 3 });
});
