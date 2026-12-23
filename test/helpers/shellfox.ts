import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

export const mainTab = "11111111-1111-4111-8111-111111111111";

/** Tabs are files: `<id>.json` holds the owner, `<id>.exit` the program's status, `<id>.lost` marks a closed tab. */
const cli = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const dir = import.meta.dirname, args = process.argv.slice(2), action = args[1];
const file = (id, kind) => dir + '/' + id + '.' + kind;
const ok = value => console.log(JSON.stringify({ ok: true, value }));
const fail = (code, message) => { console.log(JSON.stringify({ ok: false, error: { code, message } })); process.exitCode = 1; };
fs.appendFileSync(dir + '/calls', JSON.stringify(args) + '\\n');
const scenario = SCENARIO;
if (action === 'list') {
  const id = args.at(-1);
  ok(scenario !== 'missing' && (id === MAIN || fs.existsSync(file(id, 'json'))) ? [{ id }] : []);
}
if (action === 'start') {
  if (scenario === 'bad-start') console.log('invalid');
  else if (scenario === 'old') fail('VALIDATION', 'Unknown option: --parent');
  else if (scenario === 'ambiguous') fail('VALIDATION', 'Invalid parent');
  else {
    const program = args.slice(args.indexOf('--') + 1);
    if (program[0] === 'wsl.exe') program.splice(0, 6);
    const tabId = randomUUID();
    // The keeper stands in for the Shellfox host, which outlives this command.
    const keeper = \`
      const fs = require('node:fs');
      const [program, exit, owner] = JSON.parse(process.argv[1]);
      const child = require('node:child_process').spawn(program[0], program.slice(1), { stdio: 'ignore' });
      fs.writeFileSync(owner.file, JSON.stringify({ ...owner, pid: child.pid }));
      child.on('exit', code => { fs.writeFileSync(exit + '.tmp', String(code)); fs.renameSync(exit + '.tmp', exit); });
    \`;
    const owner = { id: tabId, parent: args[args.indexOf('--parent') + 1], title: args[args.indexOf('--title') + 1], file: file(tabId, 'json') };
    spawn(process.execPath, ['-e', keeper, JSON.stringify([program, file(tabId, 'exit'), owner])], {
      detached: true, stdio: 'ignore', env: { PATH: process.env.PATH, SHELLFOX_TERMINAL_MARKER: tabId },
    }).unref();
    setTimeout(() => ok({ tabId }), scenario === 'slow' ? 150 : 0);
  }
}
if (action === 'wait') {
  const id = args.at(-1);
  setInterval(() => {
    if (fs.existsSync(file(id, 'lost'))) fail('TARGET_LOST', 'closed');
    else if (fs.existsSync(file(id, 'exit'))) ok({ tabId: id, exitCode: Number(fs.readFileSync(file(id, 'exit'), 'utf8')) });
    else return;
    process.exit();
  }, 10);
}
if (action === 'close') {
  const close = (id) => {
    fs.writeFileSync(file(id, 'lost'), '');
    const tabs = fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(dir + '/' + name, 'utf8')));
    for (const tab of tabs) if (tab.parent === id) close(tab.id);
    try { process.kill(tabs.find(tab => tab.id === id).pid, 'SIGHUP'); } catch {}
  };
  close(args[3]);
  ok({});
}
`;

export interface FakeTab {
  id: string;
  parent: string;
  title: string;
  pid: number;
}

/** Put a fake `shellfox` alone on PATH, so tests can never talk to a developer's host. */
export function fakeShellfox(t: TestContext, scenario = "") {
  mkdirSync("tmp", { recursive: true });
  const dir = mkdtempSync(resolve("tmp/shellfox-test-"));
  const saved = { ...process.env };
  t.after(() => {
    for (const name of ["PATH", "TMPDIR", "WSL_DISTRO_NAME", "SHELLFOX_TERMINAL_MARKER"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PATH = dir;
  process.env.TMPDIR = dir;
  process.env.SHELLFOX_TERMINAL_MARKER = mainTab;
  delete process.env.WSL_DISTRO_NAME;
  const source = cli.replace("SCENARIO", JSON.stringify(scenario)).replace("MAIN", JSON.stringify(mainTab));
  writeFileSync(join(dir, "shellfox"), `#!${process.execPath}\n${source}`, { mode: 0o700 });
  const log = join(dir, "calls");
  return {
    dir,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
    tabs: (): FakeTab[] =>
      readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8"))),
    /** Whether the tab's program still runs. */
    open: (id: string) => !existsSync(join(dir, `${id}.exit`)) && !existsSync(join(dir, `${id}.lost`)),
  };
}
