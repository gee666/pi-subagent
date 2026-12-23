import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openShellfoxTab } from "../runner/shellfox.js";
import { matchesProcess } from "../storage/tree-concurrency.js";
import { until } from "./helpers/message-subagent.js";
import { fakeShellfox, mainTab } from "./helpers/shellfox.js";

const nested = "22222222-2222-4222-8222-222222222222";
const key = 'worker key % ! & "';

function options() {
  return {
    mode: "auto" as const,
    signal: new AbortController().signal,
    name: "worker & test",
    cwd: process.cwd(),
    env: { SHELLFOX_TERMINAL_MARKER: mainTab },
  };
}

function program(code: string, ...args: string[]) {
  return {
    command: process.execPath,
    args: ["-e", code, ...args],
    cwd: process.cwd(),
    env: { SHELLFOX_TERMINAL_MARKER: mainTab, PI_SUBAGENT_KEY: key, PI_SUBAGENT_INTERACTIVE: "0" },
  };
}

test("off and missing context never start a terminal; required explains the failure", async () => {
  const opts = { ...options(), parentId: "" };
  assert.equal(await openShellfoxTab({ ...opts, mode: "off" }), undefined);
  assert.equal(await openShellfoxTab(opts), undefined);
  await assert.rejects(openShellfoxTab({ ...opts, mode: "required" }), /parent tab/);
  await assert.rejects(openShellfoxTab({ ...opts, signal: AbortSignal.abort() }), /abort/i);
});

const posix = { skip: process.platform === "win32", timeout: 15000 };
for (const wsl of [false, true]) {
  test(`${wsl ? "WSL" : "native"} programs run one after another in the same tab`, posix, async (t) => {
    const host = fakeShellfox(t);
    if (wsl) process.env.WSL_DISTRO_NAME = "Test Linux";
    const tab = await openShellfoxTab(options());
    assert.ok(tab);
    const check = program(
      `const e = process.env;
      process.exit(e.PI_SUBAGENT_KEY === ${JSON.stringify(key)} && e.SHELLFOX_TERMINAL_MARKER === '${tab.tabId}' &&
        e.PI_SUBAGENT_INTERACTIVE === '1' && process.argv[1] === 'a & b' ? 23 : 42);`,
      "a & b",
    );
    assert.deepEqual(await tab.run(check), { code: 23, signal: null });
    tab.pause("Paused");
    await delay(50);
    assert.ok(host.open(tab.tabId), "a pause keeps the tab");
    assert.deepEqual(await tab.run(check), { code: 23, signal: null });
    tab.release();
    assert.equal(await tab.closed, 23);
    assert.equal(check.env.PI_SUBAGENT_INTERACTIVE, "0");
    assert.deepEqual(
      readdirSync(host.dir).filter((name) => name.startsWith("pi-shellfox-")),
      [],
    );
    const log = host.calls();
    assert.equal(log.match(/"start"/g)?.length, 1);
    assert.ok(log.includes(`"--parent","${mainTab}"`));
    assert.equal(log.includes("wsl.exe"), wsl);
    assert.ok(!log.includes("worker key"));
    assert.ok(!log.includes('"close"'));
  });
}

test("a killed program reports its signal, and one that cannot start reports why", posix, async (t) => {
  fakeShellfox(t);
  const tab = await openShellfoxTab(options());
  assert.ok(tab);
  assert.deepEqual(await tab.run(program("process.kill(process.pid, 'SIGKILL')")), { code: null, signal: "SIGKILL" });
  await assert.rejects(tab.run({ ...program(""), command: "/missing/pi" }), /ENOENT/);
  tab.release();
  await tab.closed;
});

test("losing the supervisor ends the program and its tab", posix, async (t) => {
  const host = fakeShellfox(t);
  const tab = await openShellfoxTab(options());
  assert.ok(tab);
  const pidFile = join(host.dir, "pid");
  const code = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  void tab.run(program(code));
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
  tab.release();
  await tab.closed;
  assert.equal(matchesProcess(Number(readFileSync(pidFile, "utf8"))), false);
});

test("missing parent falls back before start", posix, async (t) => {
  const host = fakeShellfox(t, "missing");
  assert.equal(await openShellfoxTab({ ...options(), parentId: nested }), undefined);
  await assert.rejects(openShellfoxTab({ ...options(), mode: "required" }), /not found/);
  assert.ok(!host.calls().includes('"start"'));
});

test("only explicit unsupported --parent permits fallback after invoking start", posix, async (t) => {
  fakeShellfox(t, "old");
  assert.equal(await openShellfoxTab(options()), undefined);
  await assert.rejects(openShellfoxTab({ ...options(), mode: "required" }), /Unknown option/);
});

test("ambiguous validation errors never trigger fallback", posix, async (t) => {
  fakeShellfox(t, "ambiguous");
  await assert.rejects(openShellfoxTab(options()), /Invalid parent/);
});

test("a lost start reply cannot launch a duplicate worker", posix, async (t) => {
  const host = fakeShellfox(t, "bad-start");
  await assert.rejects(openShellfoxTab(options()));
  assert.equal(host.calls().match(/"start"/g)?.length, 1);
  assert.ok(!host.calls().includes('"close"'));
});

test("abort during start still returns the owned tab, which then closes exactly once", posix, async (t) => {
  const host = fakeShellfox(t, "slow");
  const controller = new AbortController();
  const opening = openShellfoxTab({ ...options(), signal: controller.signal });
  await until(() => host.calls().includes('"start"'));
  controller.abort();
  const tab = await opening;
  assert.ok(tab);
  await Promise.all([tab.stop(), tab.stop()]);
  assert.equal(await tab.closed, 130);
  const close = host
    .calls()
    .split("\n")
    .filter((line) => line.includes('"close"'));
  assert.deepEqual(close, [JSON.stringify(["terminals", "close", "--json", tab.tabId, "--yes"])]);
});
