import { EventEmitter } from "node:events";
import dgram from "node:dgram";
import { GroupSummary, Identity, KnownPeer, Presence } from "../types";
import { DCTP_MAGIC, DCTP_VERSION } from "./protocol";
import { Logger } from "../config";

export const DISCOVERY_GROUP = "239.255.42.69";
export const DEFAULT_DISCOVERY_PORT = 42069;
const ANNOUNCE_INTERVAL_MS = 2500;
const PEER_TTL_MS = 9000;

/**
 * LAN discovery over UDP multicast (+ broadcast fallback). No internet needed.
 * Each node announces a Presence packet; peers are tracked by node id and
 * can be found by their human code.
 *
 * Emits:
 *   "peer-online"  (peer: KnownPeer)
 *   "peer-update"  (peer: KnownPeer)
 *   "peer-offline" (peer: KnownPeer)
 */
export class Discovery extends EventEmitter {
  private sock: dgram.Socket | null = null;
  private peers = new Map<string, KnownPeer>();
  private announceTimer?: NodeJS.Timeout;
  private pruneTimer?: NodeJS.Timeout;
  private tcpPort = 0;
  private running = false;

  constructor(
    private identity: Identity,
    private groupsProvider: () => GroupSummary[],
    private logger: Logger,
    private port: number = Number(process.env.DC_DISCOVERY_PORT || DEFAULT_DISCOVERY_PORT)
  ) {
    super();
  }

  start(tcpPort: number): Promise<void> {
    this.tcpPort = tcpPort;
    this.sock = dgram.createSocket({ type: "udp4", reuseAddr: true });

    return new Promise((resolve, reject) => {
      const sock = this.sock!;
      let settled = false;
      sock.on("error", (err) => {
        this.logger.warn("discovery socket error:", err.message);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      sock.on("message", (msg, rinfo) => this.onPacket(msg, rinfo.address));

      sock.bind(this.port, () => {
        try {
          sock.addMembership(DISCOVERY_GROUP);
        } catch (err) {
          this.logger.warn("multicast join failed (broadcast fallback):", (err as Error).message);
        }
        try {
          sock.setBroadcast(true);
          sock.setMulticastTTL(1);
          sock.setMulticastLoopback(true);
        } catch {
          /* best effort */
        }
        this.running = true;
        this.announce();
        this.announceTimer = setInterval(() => this.announce(), ANNOUNCE_INTERVAL_MS);
        this.pruneTimer = setInterval(() => this.prune(), 3000);
        settled = true;
        resolve();
      });
    });
  }

  private presence(): Presence {
    return {
      magic: DCTP_MAGIC,
      v: DCTP_VERSION,
      id: this.identity.id,
      code: this.identity.code,
      name: this.identity.name,
      tcpPort: this.tcpPort,
      groups: this.groupsProvider(),
      ts: Date.now(),
    };
  }

  announce(): void {
    if (!this.sock || !this.running) return;
    const payload = Buffer.from(JSON.stringify(this.presence()), "utf8");
    const targets = [DISCOVERY_GROUP, "255.255.255.255", "127.255.255.255"];
    for (const target of targets) {
      try {
        this.sock.send(payload, 0, payload.length, this.port, target, () => {
          /* ignore per-target errors */
        });
      } catch {
        /* ignore */
      }
    }
  }

  /** Re-announce immediately (e.g. after creating a group). */
  announceNow(): void {
    this.announce();
  }

  private onPacket(msg: Buffer, host: string): void {
    if (msg.length > 64 * 1024) return;
    let p: Presence;
    try {
      p = JSON.parse(msg.toString("utf8")) as Presence;
    } catch {
      return;
    }
    if (!p || p.magic !== DCTP_MAGIC || !p.id || !p.code || !p.tcpPort) return;
    if (p.id === this.identity.id) return; // our own announcement

    const existing = this.peers.get(p.id);
    const peer: KnownPeer = {
      id: p.id,
      code: p.code,
      name: p.name || p.code,
      host,
      port: p.tcpPort,
      groups: p.groups || [],
      lastSeen: Date.now(),
      online: true,
    };
    this.peers.set(p.id, peer);

    if (!existing || !existing.online) {
      this.logger.debug(`peer online: ${peer.code} @ ${host}:${peer.port}`);
      this.emit("peer-online", peer);
    } else {
      this.emit("peer-update", peer);
    }
  }

  private prune(): void {
    const now = Date.now();
    for (const peer of this.peers.values()) {
      if (peer.online && now - peer.lastSeen > PEER_TTL_MS) {
        peer.online = false;
        this.emit("peer-offline", peer);
      }
    }
  }

  peersList(): KnownPeer[] {
    return [...this.peers.values()].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.code.localeCompare(b.code);
    });
  }

  byId(id: string): KnownPeer | undefined {
    return this.peers.get(id);
  }

  byCode(code: string): KnownPeer[] {
    const needle = code.trim().toLowerCase();
    const exact = this.peersList().filter((p) => p.code.toLowerCase() === needle);
    if (exact.length) return exact;
    return this.peersList().filter((p) => p.code.toLowerCase().startsWith(needle));
  }

  registerManualPeer(peer: Omit<KnownPeer, "lastSeen" | "online">): KnownPeer {
    const full: KnownPeer = { ...peer, lastSeen: Date.now(), online: true };
    this.peers.set(full.id, full);
    return full;
  }

  markOffline(id: string): void {
    const p = this.peers.get(id);
    if (p && p.online) {
      p.online = false;
      this.emit("peer-offline", p);
    }
  }

  stop(): void {
    this.running = false;
    if (this.announceTimer) clearInterval(this.announceTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.sock) {
      try {
        this.sock.close();
      } catch {
        /* ignore */
      }
      this.sock = null;
    }
  }
}
