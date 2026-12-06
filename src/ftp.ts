import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { FrameHeader, Member } from "./types";
import { Logger } from "./config";

/** Minimal outbound surface used by the receiver (direct socket or relay link). */
export interface Sendable {
  readonly peerId?: string;
  send(header: FrameHeader, binary?: Buffer): boolean;
}

const PART_SUFFIX = ".dctp-part";

function safeName(name: string): string {
  const base = path.basename(name || "file").replace(/[^\w.\- ()]+/g, "_");
  return base.slice(0, 200) || "file";
}

function uniquePath(dir: string, name: string): string {
  const base = safeName(name);
  let candidate = path.join(dir, base);
  if (!fs.existsSync(candidate) && !fs.existsSync(candidate + PART_SUFFIX)) return candidate;

  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  for (let i = 1; i < 10000; i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate) && !fs.existsSync(candidate + PART_SUFFIX)) return candidate;
  }
  return path.join(dir, `${Date.now()}-${base}`);
}

interface Incoming {
  xid: string;
  name: string;
  size: number;
  received: number;
  hash: crypto.Hash;
  stream: fs.WriteStream;
  tmpPath: string;
  finalPath: string;
  from: Member;
  lastEmit: number;
  startedAt: number;
}

/**
 * DCFTP receiver — "magic wormhole style" file transfer.
 * Files are auto-accepted into the inbox, written to a .dctp-part temp file,
 * verified against the sender's SHA-256, then atomically renamed.
 *
 * Emits: "file-offer", "file-progress", "file-done", "file-error"
 */
export class FileReceiver extends EventEmitter {
  private transfers = new Map<string, Incoming>();

  constructor(private inboxDir: string, private logger: Logger) {
    super();
    fs.mkdirSync(inboxDir, { recursive: true });
  }

  handle(conn: Sendable, header: FrameHeader, binary?: Buffer): void {
    switch (header.t) {
      case "file_offer":
        this.offer(conn, header);
        break;
      case "file_chunk":
        this.chunk(header, binary);
        break;
      case "file_done":
        this.done(conn, header);
        break;
      case "file_error":
        this.logger.warn("remote reported file error:", String(header.error ?? ""));
        break;
      default:
        break;
    }
  }

  private offer(conn: Sendable, header: FrameHeader): void {
    const xid = String(header.xid ?? crypto.randomUUID());
    if (this.transfers.has(xid)) return;

    const name = String(header.name ?? "file");
    const size = Number(header.size ?? 0);
    const from = (header.from as Member) ?? { id: conn.peerId ?? "?", code: "?", name: "?" };

    const finalPath = uniquePath(this.inboxDir, name);
    const tmpPath = finalPath + PART_SUFFIX;
    const stream = fs.createWriteStream(tmpPath);
    stream.on("error", (err) => this.fail(xid, err));

    this.transfers.set(xid, {
      xid,
      name,
      size,
      received: 0,
      hash: crypto.createHash("sha256"),
      stream,
      tmpPath,
      finalPath,
      from,
      lastEmit: 0,
      startedAt: Date.now(),
    });

    conn.send({ t: "file_accept", xid });
    this.emit("file-offer", { xid, name, size, from });
  }

  private chunk(header: FrameHeader, binary?: Buffer): void {
    const t = this.transfers.get(String(header.xid ?? ""));
    if (!t || !binary || binary.length === 0) return;
    t.received += binary.length;
    t.hash.update(binary);
    t.stream.write(binary);

    const now = Date.now();
    if (now - t.lastEmit > 150 || (t.size > 0 && t.received >= t.size)) {
      t.lastEmit = now;
      this.emit("file-progress", {
        xid: t.xid,
        name: t.name,
        received: t.received,
        size: t.size,
        from: t.from,
      });
    }
  }

  private done(conn: Sendable, header: FrameHeader): void {
    const xid = String(header.xid ?? "");
    const t = this.transfers.get(xid);
    if (!t) return;
    this.transfers.delete(xid);

    const expected = header.sha256 ? String(header.sha256) : undefined;
    const actual = t.hash.digest("hex");

    t.stream.end(() => {
      if (expected && expected !== actual) {
        try {
          fs.unlinkSync(t.tmpPath);
        } catch {
          /* ignore */
        }
        const error = "checksum mismatch";
        this.logger.warn(`file ${t.name} failed: ${error}`);
        this.emit("file-error", { xid, name: t.name, from: t.from, error });
        conn.send({ t: "file_error", xid, error });
        return;
      }
      try {
        fs.renameSync(t.tmpPath, t.finalPath);
      } catch (err) {
        this.fail(xid, err as Error);
        return;
      }
      this.emit("file-done", {
        xid,
        name: t.name,
        path: t.finalPath,
        size: t.received,
        from: t.from,
        sha256: actual,
        ms: Date.now() - t.startedAt,
      });
    });
  }

  private fail(xid: string, err: Error): void {
    const t = this.transfers.get(xid);
    if (!t) return;
    this.transfers.delete(xid);
    try {
      t.stream.destroy();
      fs.unlinkSync(t.tmpPath);
    } catch {
      /* ignore */
    }
    this.logger.warn(`file ${t.name} failed:`, err.message);
    this.emit("file-error", { xid, name: t.name, from: t.from, error: err.message });
  }

  cancelAll(): void {
    for (const xid of [...this.transfers.keys()]) {
      const t = this.transfers.get(xid);
      if (!t) continue;
      try {
        t.stream.destroy();
        fs.unlinkSync(t.tmpPath);
      } catch {
        /* ignore */
      }
    }
    this.transfers.clear();
  }
}
