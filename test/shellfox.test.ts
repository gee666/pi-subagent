import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchShellfox } from "../runner/shellfox.js";

const parent = "11111111-1111-4111-8111-111111111111";
const nested = "22222222-2222-4222-8222-222222222222";
const tabId = "33333333-3333-4333-8333-333333333333";
const key = 'worker key % ! & "';

function options() {
  return {
    mode: "auto" as const,
    signal: new AbortController().signal,
    command: process.execPath,
    name: "worker & test",
    cwd: process.cwd(),
    args: [
      "-e",
      `
      const e = process.env;
      process.exit(e.PI_SUBAGENT_KEY === ${JSON.stringify(key)} && e.PI_SUBAGENT_CHANNEL === 'channel' &&
        e.SHELLFOX_TERMINAL_MARKER === '${tabId}' && e.PI_SUBAGENT_INTERACTIVE === '1' &&
        process.argv[1] === 'a & b' ? 23 : 42);
    `,
      "a & b",
    ],
    env: {
      SHELLFOX_TERMINAL_MARKER: parent,
      PI_SUBAGENT_KEY: key,
      PI_SUBAGENT_CHANNEL: "channel",
      PI_SUBAGENT_INTERACTIVE: "0",
    },
  };
}

test("off and missing context never start a terminal; required explains the failure", async () => {
  const opts = { ...options(), parentId: "" };
  assert.equal(await launchShellfox({ ...opts, mode: "off" }), undefined);
  assert.equal(await launchShellfox(opts), undefined);
  await assert.rejects(launchShellfox({ ...opts, mode: "required" }), /parent tab/);
  await assert.rejects(launchShellfox({ ...opts, signal: AbortSignal.abort() }), /abort/i);
});

// Isolate PATH completely so these tests can never talk to a developer's host.
function fakeCli(t: TestContext, scenario: string) {
  mkdirSync("tmp", { recursive: true });
  const dir = mkdtempSync(resolve("tmp/shellfox-test-"));
  const saved = { ...process.env };
  t.after(() => {
    for (const name of ["PATH", "TMPDIR", "WSL_DISTRO_NAME"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PATH = dir;
  process.env.TMPDIR = dir;
  delete process.env.WSL_DISTRO_NAME;
  const log = join(dir, "calls");
  writeFileSync(
    join(dir, "shellfox"),
    `#!${process.execPath}
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const __dirname=import.meta.dirname;
const args = process.argv.slice(2);
const action = args[1];
const scenario = ${JSON.stringify(scenario)};
const tabId = '${tabId}';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const ok = value => console.log(JSON.stringify({ok:true,value}));
if (action === 'list') ok(scenario === 'missing' ? [] : [{id:args.at(-1), lifecycle:args.at(-1)==='${nested}'?'closed':'open'}]);
if (action === 'start') {
  if (scenario === 'bad-start') console.log('invalid');
  else if (scenario === 'old' || scenario === 'ambiguous') {
    console.log(JSON.stringify({ok:false,error:{code:'VALIDATION',message:scenario==='old'?'Unknown option: --parent':'Invalid parent'}}));
    process.exitCode=2;
  }
  else if (scenario === 'slow') setTimeout(() => ok({tabId}), 150);
  else {
    const program = args.slice(args.indexOf('--') + 1);
    if (program[0] === 'wsl.exe') program.splice(0, 6);
    const result = spawnSync(program[0],program.slice(1),{
      env:{SHELLFOX_TERMINAL_MARKER:tabId}, cwd:process.cwd()
    });
    fs.writeFileSync(__dirname+'/status', String(result.status));
    ok({tabId});
  }
}
if (action === 'wait') {
  if (scenario === 'slow') setTimeout(()=>process.exit(1), 3000);
  else if (scenario === 'lost') {console.log(JSON.stringify({ok:false,error:{code:'TARGET_LOST',message:'closed'}})); process.exitCode=1;}
  else ok({tabId,exitCode:Number(fs.readFileSync(__dirname+'/status'))});
}
if (action === 'close') ok({});
`,
    { mode: 0o700 },
  );
  return () => (existsSync(log) ? readFileSync(log, "utf8") : "");
}

const posix = { skip: process.platform === "win32" };
for (const wsl of [false, true]) {
  test(
    `Shellfox ${wsl ? "WSL" : "native"} preserves worker arguments and replaces the parent marker`,
    posix,
    async (t) => {
      const calls = fakeCli(t, "success");
      if (wsl) process.env.WSL_DISTRO_NAME = "Test Linux";
      const opts = options();
      const child = await launchShellfox({ ...opts, parentId: wsl ? nested : undefined });
      assert.equal(child?.tabId, tabId);
      assert.equal(await child?.exit, 23);
      child?.stop();
      assert.equal(opts.env.PI_SUBAGENT_INTERACTIVE, "0");
      const log = calls();
      assert.ok(log.includes(JSON.stringify(["--parent", wsl ? nested : parent]).slice(1, -1)));
      assert.equal(log.includes("wsl.exe"), wsl);
      assert.ok(!log.includes("worker key"));
      assert.ok(!log.includes('"close"'));
    },
  );
}

test("missing parent falls back before start", posix, async (t) => {
  const calls = fakeCli(t, "missing");
  assert.equal(await launchShellfox(options()), undefined);
  await assert.rejects(launchShellfox({ ...options(), mode: "required" }), /not found/);
  assert.ok(!calls().includes('"start"'));
});

test("only explicit unsupported --parent permits fallback after invoking start", posix, async (t) => {
  fakeCli(t, "old");
  assert.equal(await launchShellfox(options()), undefined);
  await assert.rejects(launchShellfox({ ...options(), mode: "required" }), /Unknown option/);
});

test("ambiguous validation errors never trigger fallback", posix, async (t) => {
  fakeCli(t, "ambiguous");
  await assert.rejects(launchShellfox(options()), /Invalid parent/);
});

test("a lost start reply cannot launch a duplicate worker", posix, async (t) => {
  const calls = fakeCli(t, "bad-start");
  await assert.rejects(launchShellfox(options()));
  assert.equal(calls().match(/"start"/g)?.length, 1);
  assert.ok(!calls().includes('"close"'));
});

test("manual close reports interruption without issuing another close", posix, async (t) => {
  const calls = fakeCli(t, "lost");
  const child = await launchShellfox(options());
  assert.equal(await child?.exit, 130);
  assert.ok(!calls().includes('"close"'));
});

test("abort during start waits for the owned ID, then closes exactly once", posix, async (t) => {
  const calls = fakeCli(t, "slow");
  const controller = new AbortController();
  const launch = launchShellfox({ ...options(), signal: controller.signal });
  for (let i = 0; i < 200 && !calls().includes('"start"'); i++) await delay(10);
  controller.abort();
  const child = await launch;
  child?.stop();
  assert.equal(await child?.exit, 130);
  const close = calls()
    .split("\n")
    .filter((line) => line.includes('"close"'));
  assert.deepEqual(close, [JSON.stringify(["terminals", "close", "--json", tabId, "--yes"])]);
});
