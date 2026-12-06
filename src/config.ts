import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DcPaths {
  home: string;
  identity: string;
  peers: string;
  groups: string;
  history: string;
  inbox: string;
  logs: string;
}

export function dcHome(): string {
  return process.env.DC_HOME || path.join(os.homedir(), ".dc");
}

export function dcPaths(customHome?: string): DcPaths {
  const home = customHome || dcHome();
  return {
    home,
    identity: path.join(home, "identity.json"),
    peers: path.join(home, "peers.json"),
    groups: path.join(home, "groups.json"),
    history: path.join(home, "history.json"),
    inbox: path.join(home, "inbox"),
    logs: path.join(home, "logs"),
  };
}

export function ensureDirs(p: DcPaths = dcPaths()): DcPaths {
  for (const dir of [p.home, p.inbox, p.logs]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return p;
}

export function loadJson<T>(file: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function saveJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

/** Simple logger that never writes to stdout while the TUI owns the terminal. */
export function createLogger(level: string = process.env.DC_LOG_LEVEL || "info") {
  const order = { debug: 0, info: 1, warn: 2, error: 3 } as const;
  const min = (order as Record<string, number>)[level] ?? 1;
  const write = (lvl: keyof typeof order, ...args: unknown[]) => {
    if (order[lvl] < min) return;
    const line = `[${new Date().toISOString()}] ${lvl.toUpperCase()} ${args
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ")}`;
    if (process.env.DC_LOG_TO_FILE === "1") {
      try {
        fs.appendFileSync(path.join(dcPaths().logs, "dc.log"), line + "\n");
      } catch {
        /* ignore */
      }
    } else {
      // stderr keeps stdout free for tooling; the TUI overrides where needed.
      process.stderr.write(line + "\n");
    }
  };
  return {
    debug: (...a: unknown[]) => write("debug", ...a),
    info: (...a: unknown[]) => write("info", ...a),
    warn: (...a: unknown[]) => write("warn", ...a),
    error: (...a: unknown[]) => write("error", ...a),
  };
}

export type Logger = ReturnType<typeof createLogger>;
