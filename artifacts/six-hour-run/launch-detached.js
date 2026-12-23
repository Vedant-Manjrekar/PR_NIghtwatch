#!/usr/bin/env node
// Launch a single detached supervised process; usage: node launch-detached.js <name> <command> [args...]
// Logs to artifacts/six-hour-run/logs/<name>.stdout.log, writes PID to artifacts/six-hour-run/<name>.launcher.pid
const fs = require("fs");
const path = require("path");
const cp = require("child_process");

const root = path.resolve(__dirname, "../..");
const [name, cmd, ...args] = process.argv.slice(2);
if (!name || !cmd) {
  console.error("usage: launch-detached.js <name> <command> [args...]");
  process.exit(2);
}
const logsDir = path.join(root, "artifacts/six-hour-run/logs");
fs.mkdirSync(logsDir, { recursive: true });
const logFd = fs.openSync(path.join(logsDir, name + ".stdout.log"), "a");
const child = cp.spawn(cmd, args, {
  cwd: root,
  detached: true,
  stdio: ["ignore", logFd, logFd],
});
child.unref();
fs.writeFileSync(path.join(root, "artifacts/six-hour-run", name + ".launcher.pid"), String(child.pid) + "\n");
console.log(name + " launcher_pid=" + child.pid);
