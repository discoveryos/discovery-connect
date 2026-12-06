import { EventEmitter } from "node:events";
import net from "node:net";
import { PeerConnection } from "./connection";
import { DcFrame, FrameHeader, GroupSummary } from "../types";

interface HubClient {
  conn: PeerConnection;
  id?: string;
  code?: string;
  name?: string;
  groups?: GroupSummary[];
}

interface RosterEntry {
  id: string;
  code: string;
  name: string;
  groups: GroupSummary[];
}

/**
 * DcHub — a small self-hosted relay/rendezvous server.
 *
 * Every client opens one DCTP session, sends `hello`, and is added to the
 * roster. The hub broadcasts the full roster as `peer_list`, and forwards any
 * frame carrying a `to` target id (adding a `from` member). Frames without a
 * target are broadcast to every other client. This lets `dc` work across the
 * internet through one reachable address instead of relying on LAN multicast.
 */
export class DcHub extends EventEmitter {
  private server: net.Server;
  private clients = new Set<HubClient>();
  private byId = new Map<string, HubClient>();
  private _port = 0;

  constructor() {
    super();
    this.server = net.createServer({ allowHalfOpen: false }, (socket) => {
      const conn = new PeerConnection(
        socket,
        "in",
        socket.remoteAddress ?? "unknown",
        socket.remotePort ?? 0
      );
      const client: HubClient = { conn };
      this.clients.add(client);

      conn.on("frame", (frame: DcFrame) => this.onFrame(client, frame));
      conn.on("conn-error", (err: Error) =>
        this.emit("client-error", { address: conn.remoteAddress, message: err.message })
      );
      conn.on("conn-close", () => this.drop(client));
    });
    this.server.on("error", (err) => this.emit("server-error", err));
  }

  listen(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server.once("error", onError);
      this.server.listen(port, () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        this._port = typeof addr === "object" && addr ? addr.port : port;
        resolve(this._port);
      });
    });
  }

  get port(): number {
    return this._port;
  }

  get size(): number {
    return this.byId.size;
  }

  close(): Promise<void> {
    for (const c of this.clients) c.conn.destroy();
    this.clients.clear();
    this.byId.clear();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private onFrame(client: HubClient, frame: DcFrame): void {
    const h = frame.header;

    if (h.t === "hello") {
      this.register(client, h);
      return;
    }
    if (h.t === "ping" || h.t === "pong") return;
    if (!client.id) return;

    const from = { id: client.id, code: client.code ?? "?", name: client.name ?? client.code ?? "?" };
    const to = String(h.to ?? "");
    if (to) {
      const dest = this.byId.get(to);
      if (!dest) return;
      dest.conn.send({ ...h, from }, frame.binary);
      return;
    }

    // No target: fan out to everyone except the sender.
    for (const other of this.clients) {
      if (other === client || !other.id) continue;
      other.conn.send({ ...h, from }, frame.binary);
    }
  }

  private register(client: HubClient, h: FrameHeader): void {
    const id = String(h.id ?? "");
    if (!id) return;

    const prev = this.byId.get(id);
    if (prev && prev !== client) {
      prev.conn.destroy();
      this.clients.delete(prev);
    }

    client.id = id;
    client.code = String(h.code ?? id);
    client.name = String(h.name ?? client.code);
    client.groups = Array.isArray(h.groups) ? (h.groups as GroupSummary[]) : [];
    this.byId.set(id, client);
    this.emit("peer-joined", { id, code: client.code, name: client.name });
    this.broadcastRoster();
  }

  private drop(client: HubClient): void {
    this.clients.delete(client);
    if (!client.id) return;
    if (this.byId.get(client.id) === client) this.byId.delete(client.id);
    this.emit("peer-left", { id: client.id, code: client.code });
    this.broadcastRoster();
  }

  private roster(): RosterEntry[] {
    return [...this.byId.values()].map((c) => ({
      id: c.id!,
      code: c.code ?? c.id!,
      name: c.name ?? c.code ?? c.id!,
      groups: c.groups ?? [],
    }));
  }

  private broadcastRoster(): void {
    const peers = this.roster();
    for (const c of this.clients) {
      if (!c.id) continue;
      c.conn.send({ t: "peer_list", peers });
    }
  }
}
