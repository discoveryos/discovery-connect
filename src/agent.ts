import { spawn } from "node:child_process";

export interface AgentOptions {
  /** Command template, e.g. "opencode run {prompt}". Defaults to $DC_AGENT_CMD or "opencode run". */
  command?: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface AgentResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

/** Split a command string into argv, honouring simple double quotes. */
export function shellSplit(input: string): string[] {
  const matches = input.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  return matches.map((m) => m.replace(/^"|"$/g, ""));
}

/**
 * Runs a coding agent (opencode by default) for a prompt and streams output.
 * This is intentionally a thin bridge so any CLI agent can be plugged in.
 */
export function runAgent(
  prompt: string,
  opts: AgentOptions = {},
  onChunk?: (chunk: string) => void
): Promise<AgentResult> {
  const raw = opts.command || process.env.DC_AGENT_CMD || "opencode run";
  const parts = shellSplit(raw);
  if (parts.length === 0) return Promise.resolve({ code: -1, output: "empty agent command", timedOut: false });

  const template = parts.slice(1);
  const hasPlaceholder = template.some((p) => p.includes("{prompt}"));
  const args = (hasPlaceholder ? template : [...template, prompt]).map((p) =>
    p.replace(/\{prompt\}/g, prompt)
  );

  return new Promise<AgentResult>((resolve) => {
    let output = "";
    let timedOut = false;
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn(parts[0], args, {
        cwd: opts.cwd || process.cwd(),
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ code: -1, output: String(err), timedOut: false });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref?.();
    }, opts.timeoutMs ?? 180000);

    const collect = (buf: Buffer) => {
      const text = buf.toString("utf8");
      output += text;
      onChunk?.(text);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    child.on("error", (err) => {
      output += `\n[agent error] ${err.message}`;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}
