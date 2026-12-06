import { EventEmitter } from "node:events";
import net from "node:net";
import crypto from "node:crypto";
import { FrameParser, encodeFrame } from "./protocol";
import { DcFrame, FrameHeader, GroupSummary, Identity } from "../types";

export type Direction = "in" | "out";

/**
 * One TCP session speaking DCTP. Emits:
 *   "frame"        (frame: DcFrame)
 *   "conn-error"   (err: Error)
 *   "conn-close"   ()
 */
export class PeerConnection extends EventEmitter {
  readonly cid = crypto.randomUUID();
  peerId?: string;
  peerCode?: string;
  peerName?: string;

  private parser = new FrameParser();
  private disposed = false;

  constructor(
    readonly socket: net.Socket,
    readonly direction: Direction,
    readonly remoteAddress: string,
    readonly remotePort: number
  ) {
    super();
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);

    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (err: Error) => this.emit("conn-error", err));
    socket.on("close", () => {
      if (this.disposed) return;
      this.disposed = true;
      this.emit("conn-close");
    });
  }

  private onData(chunk: Buffer): void {
    let frames: DcFrame[];
    try {
      frames = this.parser.push(chunk);
    } catch (err) {
      this.emit("conn-error", err);
      this.destroy();
      return;
    }
    for (const frame of frames) this.emit("frame", frame);
  }

  /** Encode and write a frame. Returns false when the socket buffer is full. */
  send(header: FrameHeader, binary?: Buffer): boolean {
    if (!this.open) return false;
    try {
      return this.socket.write(encodeFrame(header, binary));
    } catch (err) {
      this.emit("conn-error", err);
      this.destroy();
      return false;
    }
  }

  sendHello(identity: Identity, tcpPort: number, groups: GroupSummary[]): void {
    this.send({
      t: "hello",
      v: 1,
      id: identity.id,
      code: identity.code,
      name: identity.name,
      tcpPort,
      groups,
    });
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    this.emit("conn-close");
  }

  get open(): boolean {
    return !this.disposed && !this.socket.destroyed;
  }
}
