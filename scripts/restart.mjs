import { execSync, spawn } from "node:child_process";
import fs from "node:fs";

/**
 * Restarts the dev server so a changed .env is picked up.
 * Only ever signals a process whose command line runs this project's server.
 */
const port = Number(process.env.PORT ?? 3000);

function listeningPid() {
  try {
    const out = execSync(`ss -ltnp 2>/dev/null | grep ':${port} '`, {
      encoding: "utf8",
      shell: "/bin/bash",
    });
    const match = /pid=(\d+)/.exec(out);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function cmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    return "";
  }
}

const pid = listeningPid();
if (pid) {
  const cmd = cmdline(pid);
  if (!cmd.includes("server/index.ts")) {
    console.error(`port ${port} is held by a different process (${cmd || "unknown"}) — not touching it`);
    process.exit(1);
  }
  console.log(`stopping dev server (pid ${pid})`);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}

const deadline = Date.now() + 6000;
while (listeningPid() && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 200));
}
if (listeningPid()) {
  console.error(`port ${port} is still busy after waiting; stop it manually and retry`);
  process.exit(1);
}

const child = spawn("npm", ["start"], { stdio: "inherit", env: process.env });
child.on("exit", (code) => process.exit(code ?? 0));
