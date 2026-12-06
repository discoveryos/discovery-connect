/**
 * Persistent chat history for the TUI.
 *
 * Messages are stored in `~/.dc/history.json` (one file, written atomically via
 * saveJson). System/status lines are intentionally not persisted - only real
 * chat and agent messages - so the file stays useful and compact.
 */
import { loadJson, saveJson } from "./config";

export type HistoryDir = "in" | "out" | "sys" | "agent";

export interface HistoryMessage {
  id: string;
  mid?: string;
  dir: HistoryDir;
  label: string;
  text: string;
  ts: number;
  status?: "sent" | "seen";
  readSent?: boolean;
}

export interface HistoryConversation {
  key: string;
  kind: "peer" | "group";
  title: string;
  code: string;
  messages: HistoryMessage[];
}

interface HistoryFile {
  version: number;
  conversations: HistoryConversation[];
}

export const HISTORY_VERSION = 1;
export const DEFAULT_HISTORY_LIMIT = 1000;

const DIRS = new Set<HistoryDir>(["in", "out", "sys", "agent"]);

function normalizeMessage(raw: any): HistoryMessage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (typeof raw.id !== "string" || !raw.id) return undefined;
  if (typeof raw.text !== "string") return undefined;
  if (!DIRS.has(raw.dir)) return undefined;

  const ts = Number(raw.ts);
  return {
    id: raw.id,
    mid: typeof raw.mid === "string" ? raw.mid : undefined,
    dir: raw.dir,
    label: typeof raw.label === "string" ? raw.label : "",
    text: raw.text,
    ts: Number.isFinite(ts) ? ts : Date.now(),
    status: raw.status === "seen" ? "seen" : raw.status === "sent" ? "sent" : undefined,
    readSent: raw.readSent === true ? true : undefined,
  };
}

export class HistoryStore {
  private saveTimer?: NodeJS.Timeout;
  private pending: HistoryConversation[] | null = null;

  constructor(
    private file: string,
    private limit = DEFAULT_HISTORY_LIMIT
  ) {}

  /** Load saved conversations, newest messages only. Corrupt files are ignored. */
  load(): HistoryConversation[] {
    const data = loadJson<HistoryFile | HistoryConversation[]>(this.file, {
      version: HISTORY_VERSION,
      conversations: [],
    } as HistoryFile);
    const list = Array.isArray(data)
      ? data
      : data && Array.isArray((data as HistoryFile).conversations)
      ? (data as HistoryFile).conversations
      : [];

    const byKey = new Map<string, HistoryConversation>();
    for (const raw of list) {
      const c = raw as any;
      if (!c || typeof c !== "object") continue;
      if (typeof c.key !== "string" || !c.key) continue;
      if (c.kind !== "peer" && c.kind !== "group") continue;
      if (!Array.isArray(c.messages)) continue;

      const messages: HistoryMessage[] = [];
      for (const m of c.messages) {
        const msg = normalizeMessage(m);
        if (msg && msg.dir !== "sys") messages.push(msg);
      }
      const trimmed = messages.slice(-this.limit);
      if (!trimmed.length) continue;

      byKey.set(c.key, {
        key: c.key,
        kind: c.kind,
        title: String(c.title || c.code || c.key),
        code: String(c.code || ""),
        messages: trimmed,
      });
    }
    return [...byKey.values()];
  }

  /** Debounced save; call after any message/status change. */
  scheduleSave(conversations: HistoryConversation[], delayMs = 200): void {
    this.pending = this.snapshot(conversations);
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.writePending();
    }, delayMs);
    // Do not keep the process alive just for a history flush.
    this.saveTimer.unref?.();
  }

  /** Write any pending snapshot immediately (used when quitting). */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    this.writePending();
  }

  /** Immediate save. Returns false if the file could not be written. */
  save(conversations: HistoryConversation[]): boolean {
    try {
      saveJson(this.file, {
        version: HISTORY_VERSION,
        conversations: this.snapshot(conversations),
      });
      return true;
    } catch {
      return false;
    }
  }

  private writePending(): void {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    try {
      saveJson(this.file, { version: HISTORY_VERSION, conversations: pending });
    } catch {
      /* history is best-effort; never crash the TUI over it */
    }
  }

  private snapshot(conversations: HistoryConversation[]): HistoryConversation[] {
    const out: HistoryConversation[] = [];
    for (const c of conversations) {
      if (!c || typeof c.key !== "string" || !c.key) continue;
      const messages = (c.messages ?? [])
        .filter((m) => m && m.dir !== "sys")
        .slice(-this.limit)
        .map((m) => ({ ...m }));
      if (!messages.length) continue;
      out.push({
        key: c.key,
        kind: c.kind === "group" ? "group" : "peer",
        title: String(c.title || c.code || c.key),
        code: String(c.code || ""),
        messages,
      });
    }
    return out;
  }
}
