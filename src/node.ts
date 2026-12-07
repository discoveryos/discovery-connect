import { EventEmitter } from "node:events";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import {
  AgentRequestInfo,
  DcFrame,
  FrameHeader,
  Group,
  GroupJoinRequest,
  GroupSummary,
  Identity,
  KnownPeer,
  Member,
} from "./types";
import { createLogger, dcPaths, DcPaths, ensureDirs, loadJson, Logger, saveJson } from "./config";
import { loadOrCreateIdentity } from "./identity";
import { DcServer } from "./net/server";
import { Discovery, DEFAULT_DISCOVERY_PORT } from "./net/discovery";
import { PeerConnection } from "./net/connection";
import { GroupStore } from "./groups";
import { FileReceiver } from "./ftp";
import { runAgent } from "./agent";
import {
  createRegistryFromEnv,
  normalizeHub,
  PeerRegistry,
  RegistryEntry,
} from "./net/chain";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseHostPort(address: string): { host: string; port: number } {
  const s = address.trim().replace(/^https?:\/\//, "");
  const i = s.lastIndexOf(":");
  if (i < 0) return { host: s || "127.0.0.1", port: 42070 };
  return { host: s.slice(0, i) || "127.0.0.1", port: Number(s.slice(i + 1)) || 42070 };
}

/**
 * A peer reached through the relay hub. Implements the same surface as
 * PeerConnection for the parts DcNode uses; every send is tagged with `to`
 * so the hub can route it.
 */
export class RelayPeer extends EventEmitter {
  peerId: string;
  peerCode: string;
  peerName: string;
  readonly direction = "in" as const;
  readonly remoteAddress = "relay";
  readonly remotePort = 0;

  constructor(
    private hub: PeerConnection,
    member: Member,
    readonly hubAddress: string = ""
  ) {
    super();
    this.peerId = member.id;
    this.peerCode = member.code;
    this.peerName = member.name;
  }

  get open(): boolean {
    return this.hub.open;
  }

  get socket(): net.Socket {
    return this.hub.socket;
  }

  send(header: FrameHeader, binary?: Buffer): boolean {
    return this.hub.send({ ...header, to: this.peerId }, binary);
  }

  destroy(): void {
    this.emit("conn-close");
  }
}

export type Session = PeerConnection | RelayPeer;

export interface DcNodeOptions {
  identity?: Identity;
  tcpPort?: number;
  discovery?: boolean;
  discoveryPort?: number;
  home?: string;
  logger?: Logger;
  allowAgent?: boolean;
  agentCommand?: string;
  /** Relay hub address, e.g. "1.2.3.4:42070". Enables WAN/server mode. */
  relay?: string;
  /** Optional on-chain peer registry (defaults to env-configured chain). */
  registry?: PeerRegistry;
}

export interface JoinResult {
  approved: boolean;
  group?: Group;
  reason?: string;
}

type PendingJoin = {
  kind: "join";
  pendingId: string;
  group: Group;
  request: GroupJoinRequest;
  conn: Session;
};
type PendingAgent = {
  kind: "agent";
  pendingId: string;
  info: AgentRequestInfo;
  conn: Session;
};
export type PendingItem = PendingJoin | PendingAgent;

interface ResolvedOptions {
  tcpPort: number;
  discovery: boolean;
  discoveryPort: number;
  allowAgent: boolean;
  agentCommand?: string;
  relay?: string;
}

/**
 * DcNode — the runtime engine behind `dc`.
 *
 * Combines LAN discovery (UDP multicast), a DCTP TCP server, outbound sessions,
 * DCFTP file transfers, group membership/relay, typing indicators, and the
 * coding-agent bridge. Emits high-level events consumed by the TUI or scripts.
 */
export class DcNode extends EventEmitter {
  readonly identity: Identity;
  readonly paths: DcPaths;

  private logger: Logger;
  private opts: ResolvedOptions;
  private server: DcServer;
  private discovery?: Discovery;
  private groupStore: GroupStore;
  private fileReceiver: FileReceiver;

  private connections = new Map<string, Session>();
  private knownPeers = new Map<string, KnownPeer>();
  private relayConns = new Map<string, PeerConnection>();
  private relayLinks = new Map<string, RelayPeer>();
  private relayTimers = new Map<string, NodeJS.Timeout>();
  private relayAddress?: string;
  private registry?: PeerRegistry;
  private pending = new Map<string, PendingItem>();
  private joinResolvers = new Map<string, { resolve: (v: JoinResult) => void; timer: NodeJS.Timeout }>();
  private agentCollectors = new Map<string, { output: string }>();
  private _port = 0;
  private running = false;

  constructor(options: DcNodeOptions = {}) {
    super();
    this.identity = options.identity ?? loadOrCreateIdentity();
    this.paths = ensureDirs(dcPaths(options.home));
    this.logger = options.logger ?? createLogger(process.env.DC_LOG_LEVEL || "warn");
    this.opts = {
      tcpPort: options.tcpPort ?? Number(process.env.DC_TCP_PORT || 0),
      discovery: options.discovery ?? process.env.DC_DISCOVERY !== "0",
      discoveryPort: options.discoveryPort ?? Number(process.env.DC_DISCOVERY_PORT || DEFAULT_DISCOVERY_PORT),
      allowAgent: options.allowAgent ?? process.env.DC_ALLOW_AGENT === "1",
      agentCommand: options.agentCommand ?? process.env.DC_AGENT_CMD,
      relay: options.relay ?? process.env.DC_SERVER ?? process.env.DC_RELAY,
    };

    this.groupStore = new GroupStore(this.paths.groups);
    this.fileReceiver = new FileReceiver(this.paths.inbox, this.logger);
    this.server = new DcServer();
    this.registry = options.registry ?? createRegistryFromEnv(this.logger);

    this.fileReceiver.on("file-offer", (e) => this.emit("file-offer", e));
    this.fileReceiver.on("file-progress", (e) => this.emit("file-progress", e));
    this.fileReceiver.on("file-done", (e) => this.emit("file-done", e));
    this.fileReceiver.on("file-error", (e) => this.emit("file-error", e));

    this.loadKnownPeers();
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    this.server.on("connection", (conn: PeerConnection) => this.attach(conn));
    this.server.on("server-error", (err: Error) => this.logger.warn("server error:", err.message));
    this._port = await this.server.listen(this.opts.tcpPort);

    if (this.opts.discovery) {
      const discovery = new Discovery(
        this.identity,
        () => this.groupStore.summaries(),
        this.logger,
        this.opts.discoveryPort
      );
      discovery.on("peer-online", (p: KnownPeer) => this.onPeerOnline(p));
      discovery.on("peer-update", (p: KnownPeer) => this.onPeerUpdate(p));
      discovery.on("peer-offline", (p: KnownPeer) => this.onPeerOffline(p));
      try {
        await discovery.start(this._port);
        this.discovery = discovery;
      } catch (err) {
        this.logger.warn("discovery unavailable, running in direct mode:", (err as Error).message);
        discovery.stop();
      }
    }

    if (this.opts.relay) {
      this.connectRelay(this.opts.relay, true);
    }

    this.emit("started", { id: this.identity.id, code: this.identity.code, port: this._port });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const timer of this.relayTimers.values()) clearTimeout(timer);
    this.relayTimers.clear();
    for (const conn of this.relayConns.values()) conn.destroy();
    this.relayConns.clear();
    this.relayLinks.clear();
    for (const conn of this.connections.values()) conn.destroy();
    this.connections.clear();
    this.discovery?.stop();
    this.discovery = undefined;
    this.fileReceiver.cancelAll();
    for (const resolver of this.joinResolvers.values()) {
      clearTimeout(resolver.timer);
      resolver.resolve({ approved: false, reason: "shutdown" });
    }
    this.joinResolvers.clear();
    await this.server.close();
    this.emit("stopped");
  }

  // --------------------------------------------------------------- accessors

  get tcpPort(): number {
    return this._port;
  }

  get code(): string {
    return this.identity.code;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get relayServer(): string | undefined {
    return this.relayAddress;
  }

  get relayOnline(): boolean {
    for (const conn of this.relayConns.values()) if (conn.open) return true;
    return false;
  }

  /** Every hub this node is currently joined to. */
  get relayServers(): string[] {
    return [...this.relayConns.keys()];
  }

  /** Join a relay hub (and make it the primary one shown in the UI). */
  setRelayServer(address: string): void {
    const next = address.trim();
    if (!next) return;
    this.connectRelay(next, true);
  }

  private async waitForRelay(
    address: string,
    timeoutMs = 5000
  ): Promise<PeerConnection | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const conn = this.relayConns.get(address);
      if (conn?.open) return conn;
      await sleep(100);
    }
    return undefined;
  }

  // --------------------------------------------------------------- registry

  get registryKind(): string | undefined {
    return this.registry?.kind;
  }

  /** Look an entry up on-chain and join the hub that hosts it. */
  async lookupRegistry(code: string): Promise<KnownPeer | undefined> {
    if (!this.registry) return undefined;
    const needle = code.trim();
    if (!needle) return undefined;
    try {
      const entry = await this.registry.lookup(needle);
      if (!entry?.hub) return undefined;
      const hub = normalizeHub(entry.hub);
      if (!hub) return undefined;
      if (!this.relayConns.get(hub)?.open) this.connectRelay(hub, false);
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        try {
          return this.resolvePeer(entry.code || needle);
        } catch {
          // Not in this hub's roster yet.
        }
        await sleep(150);
      }
      return undefined;
    } catch (err) {
      this.logger.debug("registry lookup failed:", (err as Error).message);
      return undefined;
    }
  }

  /** Publish this node's code -> hub mapping on-chain. */
  async publishRegistry(hub?: string): Promise<RegistryEntry> {
    if (!this.registry) throw new Error("chain registry not configured");
    const target =
      normalizeHub(hub) ??
      normalizeHub(process.env.DC_CHAIN_HUB) ??
      normalizeHub(process.env.DC_HUB_ADDR) ??
      normalizeHub(this.opts.relay) ??
      normalizeHub(this.relayAddress);
    if (!target) {
      throw new Error("no hub to publish; pass one or set DC_CHAIN_HUB / DC_HUB_ADDR");
    }
    const entry: RegistryEntry = {
      code: this.identity.code,
      name: this.identity.name,
      hub: target,
    };
    await this.registry.publish(entry);
    this.emit("registry-published", entry);
    return entry;
  }

  // ----------------------------------------------------------------- relay

  private connectRelay(address: string, primary = false): void {
    const key = normalizeHub(address) ?? address.trim();
    const existing = this.relayConns.get(key);
    if (existing?.open) {
      if (primary) this.relayAddress = key;
      return;
    }
    if (existing) {
      this.relayConns.delete(key);
      existing.destroy();
    }
    const pendingTimer = this.relayTimers.get(key);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.relayTimers.delete(key);
    }

    if (primary || !this.relayAddress) this.relayAddress = key;
    const { host, port } = parseHostPort(key);
    const socket = net.connect({ host, port });
    const conn = new PeerConnection(socket, "out", host, port);
    this.relayConns.set(key, conn);
    conn.on("frame", (frame: DcFrame) => this.onRelayFrame(conn, key, frame));
    conn.on("conn-error", (err: Error) => this.logger.debug(`relay ${key} error: ${err.message}`));
    conn.on("conn-close", () => this.onRelayClose(conn, key));
    conn.sendHello(this.identity, this._port, this.groupStore.summaries());
    this.emit("relay-connecting", { server: key });
  }

  private onRelayClose(conn: PeerConnection, address: string): void {
    if (this.relayConns.get(address) !== conn) return;
    this.relayConns.delete(address);
    for (const [id, peer] of [...this.knownPeers]) {
      if (peer.relay && peer.host === address) {
        this.relayLinks.delete(id);
        this.connections.delete(id);
        if (peer.online) {
          peer.online = false;
          this.emit("peer-offline", peer);
        }
      }
    }
    this.emit("relay-offline", { server: address });
    if (this.running) {
      const timer = setTimeout(() => {
        this.relayTimers.delete(address);
        if (this.running) this.connectRelay(address, address === this.relayAddress);
      }, 3000);
      this.relayTimers.set(address, timer);
    }
  }

  /** Re-advertise our groups/identity to every joined hub. */
  private announceRelay(): void {
    for (const conn of this.relayConns.values()) {
      conn.sendHello(this.identity, this._port, this.groupStore.summaries());
    }
  }

  private relayLink(
    member: Member,
    hub: PeerConnection | undefined,
    address: string
  ): RelayPeer | undefined {
    if (!hub?.open) return undefined;
    let link = this.relayLinks.get(member.id);
    if (link?.hubAddress === address) return link;
    link = new RelayPeer(hub, member, address);
    this.relayLinks.set(member.id, link);
    this.connections.set(member.id, link);
    return link;
  }

  private onRelayFrame(hub: PeerConnection, address: string, frame: DcFrame): void {
    const h = frame.header;

    if (h.t === "peer_list") {
      const list = Array.isArray(h.peers)
        ? (h.peers as Array<{ id: string; code: string; name: string; groups?: GroupSummary[] }>)
        : [];
      const seen = new Set<string>();
      for (const p of list) {
        if (!p.id || p.id === this.identity.id) continue;
        seen.add(p.id);
        const prev = this.knownPeers.get(p.id);
        // Keep an already-online route even if this hub also lists the peer.
        if (prev?.online && prev.relay && prev.host !== address) continue;
        const merged = this.upsertKnownPeer({
          id: p.id,
          code: p.code,
          name: p.name,
          host: address,
          port: 0,
          groups: p.groups ?? [],
          online: true,
          relay: true,
        });
        if (!prev?.online) this.emit("peer-online", merged);
        else this.emit("peer-update", merged);
      }
      for (const [id, peer] of [...this.knownPeers]) {
        if (peer.relay && peer.host === address && !seen.has(id)) {
          this.knownPeers.delete(id);
          this.relayLinks.delete(id);
          this.connections.delete(id);
          this.emit("peer-offline", peer);
        }
      }
      return;
    }

    if (h.t === "hello") return;
    const from = h.from as Member | undefined;
    if (!from || !from.id) return;
    const link = this.relayLink({ id: from.id, code: from.code, name: from.name }, hub, address);
    if (!link) return;
    this.onFrame(link, frame);
  }

  selfMember(): Member {
    return { id: this.identity.id, code: this.identity.code, name: this.identity.name };
  }

  groups(): Group[] {
    return this.groupStore.list();
  }

  getGroup(id: string): Group | undefined {
    return this.groupStore.get(id);
  }

  /** Discovered + remembered peers, online first. */
  peers(): KnownPeer[] {
    const merged = new Map<string, KnownPeer>();
    for (const p of this.knownPeers.values()) merged.set(p.id, { ...p });
    if (this.discovery) {
      for (const p of this.discovery.peersList()) merged.set(p.id, { ...p });
    }
    for (const [id, peer] of merged) {
      peer.online = Boolean(this.connections.get(id)?.open || (this.discovery?.byId(id)?.online ?? peer.online));
    }
    return [...merged.values()].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.code.localeCompare(b.code);
    });
  }

  pendingList(): PendingItem[] {
    return [...this.pending.values()];
  }

  // ----------------------------------------------------------- peer plumbing

  private attach(conn: PeerConnection): void {
    conn.on("frame", (frame: DcFrame) => this.onFrame(conn, frame));
    conn.on("conn-error", (err: Error) =>
      this.logger.debug(`conn error (${conn.remoteAddress}): ${err.message}`)
    );
    conn.on("conn-close", () => this.onClose(conn));
    conn.sendHello(this.identity, this._port, this.groupStore.summaries());
  }

  private onFrame(conn: Session, frame: DcFrame): void {
    const h = frame.header;
    if (h.t === "hello") {
      this.register(conn, h);
      return;
    }
    if (h.t === "ping") {
      conn.send({ t: "pong" });
      return;
    }
    if (h.t === "pong") return;
    if (!conn.peerId) return;

    switch (h.t) {
      case "message": {
        this.touchPeer(conn);
        this.emit("message", {
          from: this.memberOf(conn),
          text: String(h.text ?? ""),
          ts: Number(h.ts) || Date.now(),
          mid: String(h.mid ?? crypto.randomUUID()),
        });
        break;
      }
      case "typing": {
        this.emit("typing", { from: this.memberOf(conn), typing: Boolean(h.typing) });
        break;
      }
      case "read": {
        this.emit("message-read", { mid: String(h.mid ?? ""), from: this.memberOf(conn) });
        break;
      }
      case "file_offer":
      case "file_chunk":
      case "file_done":
      case "file_error":
        this.fileReceiver.handle(conn, h, frame.binary);
        break;
      case "group_join_request":
        this.onGroupJoinRequest(conn, h);
        break;
      case "group_join_response":
        this.onGroupJoinResponse(conn, h);
        break;
      case "group_state":
        this.onGroupState(conn, h);
        break;
      case "group_message":
        this.onGroupMessage(conn, h);
        break;
      case "group_typing":
        this.onGroupTyping(conn, h);
        break;
      case "group_leave":
        this.onGroupLeave(conn, h);
        break;
      case "agent_request":
        this.onAgentRequest(conn, h);
        break;
      case "agent_response":
        this.onAgentResponse(conn, h);
        break;
      case "agent_output":
        this.onAgentOutput(conn, h);
        break;
      case "agent_done":
        this.onAgentDone(conn, h);
        break;
      default:
        break;
    }
  }

  private register(conn: Session, hello: Record<string, unknown>): void {
    const id = String(hello.id ?? "");
    const code = String(hello.code ?? "");
    if (!id || !code || id === this.identity.id) return;
    const name = String(hello.name ?? code);
    const tcpPort = Number(hello.tcpPort) || conn.remotePort;

    conn.peerId = id;
    conn.peerCode = code;
    conn.peerName = name;

    const existing = this.connections.get(id);
    if (existing && existing !== conn) {
      if (!this.preferNew(conn, existing, id)) {
        conn.destroy();
        return;
      }
      existing.destroy();
    }
    this.connections.set(id, conn);

    this.upsertKnownPeer({
      id,
      code,
      name,
      host: conn.remoteAddress,
      port: tcpPort,
      groups: Array.isArray(hello.groups) ? (hello.groups as GroupSummary[]) : undefined,
      online: true,
    });
    this.emit("peer-connected", this.knownPeers.get(id));
  }

  /** Deterministic duplicate-connection resolution (smaller node id's outbound wins). */
  private preferNew(conn: Session, existing: Session, peerId: string): boolean {
    if (existing.direction === conn.direction) return true;
    const smaller = this.identity.id < peerId ? this.identity.id : peerId;
    const initiator = conn.direction === "out" ? this.identity.id : peerId;
    return initiator === smaller;
  }

  private onClose(conn: Session): void {
    if (!conn.peerId) return;
    if (this.connections.get(conn.peerId) === conn) {
      this.connections.delete(conn.peerId);
      const peer = this.knownPeers.get(conn.peerId);
      if (peer) {
        peer.online = false;
        this.emit("peer-disconnected", peer);
      }
    }
  }

  resolvePeer(target: string): KnownPeer {
    const needle = target.trim();
    if (!needle) throw new Error("empty peer id");
    const byId = this.discovery?.byId(needle) ?? this.knownPeers.get(needle);
    if (byId) return byId;
    if (this.discovery) {
      const matches = this.discovery.byCode(needle);
      if (matches.length) return matches[0];
    }
    const lower = needle.toLowerCase();
    const exact = [...this.knownPeers.values()].filter((p) => p.code.toLowerCase() === lower);
    if (exact.length) return exact[0];
    const prefix = [...this.knownPeers.values()].filter((p) => p.code.toLowerCase().startsWith(lower));
    if (prefix.length === 1) return prefix[0];
    if (prefix.length > 1) throw new Error(`peer id "${target}" is ambiguous (${prefix.length} matches)`);
    throw new Error(`unknown peer "${target}" - is it online?`);
  }

  private async openConnection(peer: KnownPeer): Promise<Session> {
    const existing = this.connections.get(peer.id);
    if (existing?.open) return existing;

    if (peer.relay) {
      const address = peer.host && peer.host !== "relay" ? peer.host : this.relayAddress;
      if (!address) throw new Error(`relay offline; cannot reach ${peer.code}`);
      let hub = this.relayConns.get(address);
      if (!hub?.open) {
        this.connectRelay(address, false);
        hub = await this.waitForRelay(address, 5000);
      }
      const link = this.relayLink({ id: peer.id, code: peer.code, name: peer.name }, hub, address);
      if (!link) throw new Error(`relay offline; cannot reach ${peer.code}`);
      return link;
    }

    const socket = net.connect({ host: peer.host, port: peer.port });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`connect timeout to ${peer.host}:${peer.port}`));
      }, 6000);
      const cleanup = () => {
        clearTimeout(timer);
        socket.off("connect", onConnect);
        socket.off("error", onError);
      };
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
    });

    const conn = new PeerConnection(socket, "out", peer.host, peer.port);
    this.attach(conn);
    this.register(conn, {
      id: peer.id,
      code: peer.code,
      name: peer.name,
      tcpPort: peer.port,
      groups: peer.groups ?? [],
    });
    return conn;
  }

  private async connectWithPeer(target: string): Promise<{ peer: KnownPeer; conn: Session }> {
    const peer = this.resolvePeer(target);
    const conn = await this.openConnection(peer);
    return { peer, conn };
  }

  // -------------------------------------------------------------- circle I/O

  async sendMessage(target: string, text: string, mid?: string): Promise<{ peer: KnownPeer; mid: string }> {
    const { peer, conn } = await this.connectWithPeer(target);
    const id = mid ?? crypto.randomUUID();
    conn.send({ t: "message", mid: id, text, ts: Date.now() });
    this.emit("message-sent", { to: peer, text, mid: id, ts: Date.now() });
    return { peer, mid: id };
  }

  /** Tell a peer that we have actually viewed one of their messages. */
  async sendRead(target: string, mid: string): Promise<boolean> {
    try {
      const peer = this.resolvePeer(target);
      const conn = this.connections.get(peer.id) ?? (await this.openConnection(peer));
      conn.send({ t: "read", mid });
      return true;
    } catch {
      /* best effort */
      return false;
    }
  }

  /** Fire-and-forget typing signal for a 1:1 conversation. */
  async sendTyping(target: string, typing: boolean): Promise<void> {
    try {
      const peer = this.resolvePeer(target);
      const conn = this.connections.get(peer.id) ?? (await this.openConnection(peer));
      conn.send({ t: "typing", typing: Boolean(typing) });
    } catch {
      /* typing is best-effort */
    }
  }

  /** DCFTP send with streaming backpressure and SHA-256 integrity. */
  async sendFile(
    target: string,
    filePath: string
  ): Promise<{ xid: string; name: string; size: number; peer: KnownPeer }> {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error(`${filePath} is not a regular file`);

    const { peer, conn } = await this.connectWithPeer(target);
    const xid = crypto.randomUUID();
    const name = path.basename(filePath);
    const size = stat.size;

    conn.send({ t: "file_offer", xid, name, size, from: this.selfMember() });

    const hash = crypto.createHash("sha256");
    let sent = 0;
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    for await (const chunk of stream) {
      if (!conn.open) throw new Error("connection lost during transfer");
      const buf = chunk as Buffer;
      hash.update(buf);
      sent += buf.length;
      if (!conn.send({ t: "file_chunk", xid }, buf)) await this.waitDrain(conn);
      this.emit("file-send-progress", { xid, name, sent, size, to: peer });
    }

    conn.send({ t: "file_done", xid, sha256: hash.digest("hex") });
    this.emit("file-sent", { xid, name, size, to: peer });
    return { xid, name, size, peer };
  }

  private waitDrain(conn: Session): Promise<void> {
    return new Promise((resolve) => {
      if (!conn.open) return resolve();
      const done = () => {
        conn.off("conn-close", done);
        conn.socket.off("drain", done);
        resolve();
      };
      conn.once("conn-close", done);
      conn.socket.once("drain", done);
    });
  }

  // ------------------------------------------------------------------ groups

  createGroup(name: string): Group {
    const group = this.groupStore.create(name, this.selfMember());
    this.discovery?.announceNow();
    this.announceRelay();
    this.emit("groups-changed", this.groupStore.list());
    return group;
  }

  private findGroupSummary(groupId: string): { summary: GroupSummary; admin: KnownPeer } | undefined {
    const needle = groupId.trim().toUpperCase();
    const pool = new Map<string, KnownPeer>();
    for (const p of this.knownPeers.values()) pool.set(p.id, p);
    if (this.discovery) for (const p of this.discovery.peersList()) pool.set(p.id, p);
    for (const peer of pool.values()) {
      for (const g of peer.groups ?? []) {
        if (g.id.toUpperCase() === needle) return { summary: g, admin: peer };
      }
    }
    return undefined;
  }

  async requestJoinGroup(groupId: string): Promise<JoinResult> {
    const found = this.findGroupSummary(groupId);
    if (!found) throw new Error(`group "${groupId}" not found on the network`);
    if (found.admin.id === this.identity.id) throw new Error("you already administer this group");

    const conn = await this.openConnection(found.admin);
    const rid = crypto.randomUUID();
    const request: GroupJoinRequest = {
      rid,
      groupId: found.summary.id,
      groupName: found.summary.name,
      from: this.selfMember(),
      ts: Date.now(),
    };
    conn.send({ t: "group_join_request", ...request });

    return new Promise<JoinResult>((resolve) => {
      const timer = setTimeout(() => {
        this.joinResolvers.delete(rid);
        resolve({ approved: false, reason: "timeout - admin did not respond" });
      }, 20000);
      this.joinResolvers.set(rid, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        timer,
      });
    });
  }

  approvePending(index: number): PendingItem | undefined {
    const item = this.pendingAt(index);
    if (!item) return undefined;
    this.pending.delete(item.pendingId);

    if (item.kind === "join") {
      this.groupStore.addMember(item.group.id, item.request.from);
      const group = this.groupStore.get(item.group.id)!;
      item.conn.send({
        t: "group_join_response",
        rid: item.request.rid,
        groupId: group.id,
        approved: true,
        group,
      });
      void this.broadcastGroupState(group);
      this.emit("groups-changed", this.groupStore.list());
    } else {
      item.conn.send({ t: "agent_response", xid: item.info.xid, accepted: true });
      void this.runAgentForPeer(item.conn, item.info);
    }

    this.emit("pending-changed", this.pendingList());
    return item;
  }

  denyPending(index: number): PendingItem | undefined {
    const item = this.pendingAt(index);
    if (!item) return undefined;
    this.pending.delete(item.pendingId);

    if (item.kind === "join") {
      item.conn.send({
        t: "group_join_response",
        rid: item.request.rid,
        groupId: item.group.id,
        approved: false,
        reason: "denied by admin",
      });
    } else {
      item.conn.send({
        t: "agent_response",
        xid: item.info.xid,
        accepted: false,
        reason: "declined by host",
      });
    }

    this.emit("pending-changed", this.pendingList());
    return item;
  }

  private pendingAt(index: number): PendingItem | undefined {
    if (!Number.isInteger(index) || index < 0) return undefined;
    return this.pendingList()[index];
  }

  private onGroupJoinRequest(conn: Session, h: FrameHeader): void {
    const rid = String(h.rid ?? "");
    const groupId = String(h.groupId ?? "");
    const group = this.groupStore.get(groupId);
    if (!group || group.adminId !== this.identity.id) {
      conn.send({
        t: "group_join_response",
        rid,
        groupId,
        approved: false,
        reason: "group not found on this node",
      });
      return;
    }

    const from = this.memberOf(conn);
    if (this.groupStore.isMember(group, from.id)) {
      conn.send({ t: "group_join_response", rid, groupId: group.id, approved: true, group });
      return;
    }

    const request: GroupJoinRequest = {
      rid,
      groupId: group.id,
      groupName: String(h.groupName ?? group.name),
      from,
      ts: Date.now(),
    };
    const pendingId = crypto.randomUUID();
    this.pending.set(pendingId, { kind: "join", pendingId, group, request, conn });
    this.emit("join-request", { pendingId, request, group });
    this.emit("pending-changed", this.pendingList());
  }

  private onGroupJoinResponse(conn: Session, h: FrameHeader): void {
    const rid = String(h.rid ?? "");
    const approved = Boolean(h.approved);
    let group: Group | undefined;
    if (approved && h.group) {
      group = h.group as Group;
      this.groupStore.upsert(group);
    }
    const resolver = this.joinResolvers.get(rid);
    if (resolver) {
      this.joinResolvers.delete(rid);
      resolver.resolve({ approved, group, reason: h.reason ? String(h.reason) : undefined });
    }
    this.emit("join-response", { approved, group, reason: h.reason });
    if (group) this.emit("groups-changed", this.groupStore.list());
    void conn;
  }

  private onGroupState(conn: Session, h: FrameHeader): void {
    const group = h.group as Group | undefined;
    if (!group || !group.id) return;
    this.groupStore.upsert(group);
    this.emit("groups-changed", this.groupStore.list());
    void conn;
  }

  private onGroupMessage(conn: Session, h: FrameHeader): void {
    const group = this.groupStore.get(String(h.groupId ?? ""));
    if (!group) return;
    const isAdmin = group.adminId === this.identity.id;

    let from: Member;
    if (isAdmin) {
      from = this.memberOf(conn);
      if (!this.groupStore.isMember(group, from.id)) return;
    } else {
      if (conn.peerId !== group.adminId) return;
      from = (h.from as Member) ?? this.memberOf(conn);
    }

    const text = String(h.text ?? "");
    const ts = Number(h.ts) || Date.now();
    this.emit("group-message", { groupId: group.id, groupName: group.name, from, text, ts });

    if (isAdmin) {
      void this.relayGroup(group, { t: "group_message", groupId: group.id, text, ts, from }, [from.id]);
    }
  }

  private onGroupTyping(conn: Session, h: FrameHeader): void {
    const group = this.groupStore.get(String(h.groupId ?? ""));
    if (!group) return;
    const isAdmin = group.adminId === this.identity.id;

    let from: Member;
    if (isAdmin) {
      from = this.memberOf(conn);
      if (!this.groupStore.isMember(group, from.id)) return;
    } else {
      if (conn.peerId !== group.adminId) return;
      from = (h.from as Member) ?? this.memberOf(conn);
    }

    const typing = Boolean(h.typing);
    this.emit("group-typing", { groupId: group.id, groupName: group.name, from, typing });

    if (isAdmin) {
      void this.relayGroup(
        group,
        { t: "group_typing", groupId: group.id, typing, from },
        [from.id]
      );
    }
  }

  private onGroupLeave(conn: Session, h: FrameHeader): void {
    const group = this.groupStore.get(String(h.groupId ?? ""));
    if (!group || group.adminId !== this.identity.id) return;
    const from = this.memberOf(conn);
    if (this.groupStore.removeMember(group.id, from.id)) {
      void this.broadcastGroupState(group);
      this.emit("groups-changed", this.groupStore.list());
    }
  }

  async sendGroupMessage(groupId: string, text: string): Promise<Group> {
    const group = this.groupStore.get(groupId);
    if (!group) throw new Error(`unknown group "${groupId}"`);
    const from = this.selfMember();
    const ts = Date.now();
    this.emit("group-message", { groupId: group.id, groupName: group.name, from, text, ts });

    if (group.adminId === this.identity.id) {
      void this.relayGroup(group, { t: "group_message", groupId: group.id, text, ts, from }, []);
    } else {
      const admin = this.discovery?.byId(group.adminId) ?? this.knownPeers.get(group.adminId);
      if (!admin) throw new Error("group admin is offline");
      const conn = await this.openConnection(admin);
      conn.send({ t: "group_message", groupId: group.id, text, ts });
    }
    return group;
  }

  async sendGroupTyping(groupId: string, typing: boolean): Promise<void> {
    const group = this.groupStore.get(groupId);
    if (!group) return;
    try {
      if (group.adminId === this.identity.id) {
        void this.relayGroup(
          group,
          { t: "group_typing", groupId: group.id, typing, from: this.selfMember() },
          []
        );
      } else {
        const admin = this.discovery?.byId(group.adminId) ?? this.knownPeers.get(group.adminId);
        if (!admin) return;
        const conn = this.connections.get(admin.id) ?? (await this.openConnection(admin));
        conn.send({ t: "group_typing", groupId: group.id, typing });
      }
    } catch {
      /* best effort */
    }
  }

  leaveGroup(groupId: string): boolean {
    const group = this.groupStore.get(groupId);
    if (!group) return false;
    if (group.adminId !== this.identity.id) {
      const admin = this.discovery?.byId(group.adminId) ?? this.knownPeers.get(group.adminId);
      if (admin) {
        void this.openConnection(admin)
          .then((c) => c.send({ t: "group_leave", groupId: group.id }))
          .catch(() => undefined);
      }
    }
    const ok = this.groupStore.remove(group.id);
    this.discovery?.announceNow();
    this.announceRelay();
    this.emit("groups-changed", this.groupStore.list());
    return ok;
  }

  private async relayGroup(group: Group, header: FrameHeader, excludeIds: string[]): Promise<void> {
    for (const member of group.members) {
      if (member.id === this.identity.id || excludeIds.includes(member.id)) continue;
      const peer = this.discovery?.byId(member.id) ?? this.knownPeers.get(member.id);
      if (!peer) continue;
      try {
        const conn = await this.openConnection(peer);
        conn.send(header);
      } catch {
        /* skip unreachable member */
      }
    }
  }

  private async broadcastGroupState(group: Group): Promise<void> {
    await this.relayGroup(group, { t: "group_state", group }, []);
  }

  // ------------------------------------------------------------------- agent

  private onAgentRequest(conn: Session, h: FrameHeader): void {
    const xid = String(h.xid ?? crypto.randomUUID());
    const prompt = String(h.prompt ?? "");
    const from = this.memberOf(conn);

    if (!this.opts.allowAgent) {
      conn.send({ t: "agent_response", xid, accepted: false, reason: "agent disabled on this node" });
      return;
    }

    const info: AgentRequestInfo = { xid, prompt, from };
    const pendingId = crypto.randomUUID();
    this.pending.set(pendingId, { kind: "agent", pendingId, info, conn });
    this.emit("agent-request", { pendingId, info });
    this.emit("pending-changed", this.pendingList());
  }

  private async runAgentForPeer(conn: Session, info: AgentRequestInfo): Promise<void> {
    try {
      const result = await runAgent(
        info.prompt,
        { command: this.opts.agentCommand, cwd: process.cwd() },
        (chunk) => {
          conn.send({ t: "agent_output", xid: info.xid, chunk });
          this.emit("agent-output", { xid: info.xid, from: info.from, chunk, local: false });
        }
      );
      conn.send({ t: "agent_done", xid: info.xid, code: result.code, timedOut: result.timedOut });
      this.emit("agent-done", {
        xid: info.xid,
        from: info.from,
        code: result.code,
        output: result.output,
        local: false,
      });
    } catch (err) {
      conn.send({ t: "agent_done", xid: info.xid, code: -1 });
      this.emit("agent-done", {
        xid: info.xid,
        from: info.from,
        code: -1,
        output: String(err),
        local: false,
      });
    }
  }

  /** Send a coding request to a peer; output streams back via events. */
  async requestAgent(target: string, prompt: string): Promise<string> {
    const { conn } = await this.connectWithPeer(target);
    const xid = crypto.randomUUID();
    this.agentCollectors.set(xid, { output: "" });
    conn.send({ t: "agent_request", xid, prompt, from: this.selfMember() });
    this.emit("agent-sent", { xid, prompt, local: false });
    return xid;
  }

  /** Run the local coding agent and stream output through events. */
  async runLocalAgent(prompt: string): Promise<{ code: number | null; output: string }> {
    const xid = crypto.randomUUID();
    const from = this.selfMember();
    this.emit("agent-sent", { xid, prompt, local: true });
    const result = await runAgent(
      prompt,
      { command: this.opts.agentCommand, cwd: process.cwd() },
      (chunk) => this.emit("agent-output", { xid, from, chunk, local: true })
    );
    this.emit("agent-done", { xid, from, code: result.code, output: result.output, local: true });
    return { code: result.code, output: result.output };
  }

  private onAgentResponse(conn: Session, h: FrameHeader): void {
    const xid = String(h.xid ?? "");
    if (h.accepted) this.emit("agent-accepted", { xid, from: this.memberOf(conn) });
    else
      this.emit("agent-error", {
        xid,
        from: this.memberOf(conn),
        reason: String(h.reason ?? "declined"),
      });
  }

  private onAgentOutput(conn: Session, h: FrameHeader): void {
    const xid = String(h.xid ?? "");
    const chunk = String(h.chunk ?? "");
    const collector = this.agentCollectors.get(xid);
    if (collector) collector.output += chunk;
    this.emit("agent-output", { xid, from: this.memberOf(conn), chunk, local: false });
  }

  private onAgentDone(conn: Session, h: FrameHeader): void {
    const xid = String(h.xid ?? "");
    const collector = this.agentCollectors.get(xid);
    this.agentCollectors.delete(xid);
    this.emit("agent-done", {
      xid,
      from: this.memberOf(conn),
      code: Number(h.code),
      output: collector?.output ?? "",
      local: false,
    });
  }

  // ------------------------------------------------------------ peer memory

  private memberOf(conn: Session): Member {
    return {
      id: conn.peerId ?? "?",
      code: conn.peerCode ?? "?",
      name: conn.peerName ?? conn.peerCode ?? "?",
    };
  }

  private loadKnownPeers(): void {
    const saved = loadJson<KnownPeer[]>(this.paths.peers, []);
    for (const p of saved) {
      if (!p.id) continue;
      this.knownPeers.set(p.id, { ...p, online: false });
    }
  }

  private persistKnownPeers(): void {
    const list = [...this.knownPeers.values()].map(({ online: _online, ...rest }) => rest);
    try {
      saveJson(this.paths.peers, list);
    } catch (err) {
      this.logger.debug("could not persist peers:", (err as Error).message);
    }
  }

  private upsertKnownPeer(p: {
    id: string;
    code: string;
    name: string;
    host: string;
    port: number;
    groups?: GroupSummary[];
    online?: boolean;
    relay?: boolean;
  }): KnownPeer {
    const prev = this.knownPeers.get(p.id);
    const merged: KnownPeer = {
      id: p.id,
      code: p.code,
      name: p.name,
      host: p.host || prev?.host || "127.0.0.1",
      port: p.port || prev?.port || 0,
      groups: p.groups ?? prev?.groups ?? [],
      lastSeen: Date.now(),
      online: p.online ?? prev?.online ?? true,
      relay: p.relay ?? prev?.relay ?? false,
    };
    this.knownPeers.set(p.id, merged);
    return merged;
  }

  private touchPeer(conn: Session): void {
    if (!conn.peerId) return;
    const peer = this.knownPeers.get(conn.peerId);
    if (peer) {
      peer.lastSeen = Date.now();
      peer.online = true;
    }
  }

  private onPeerOnline(peer: KnownPeer): void {
    const merged = this.upsertKnownPeer({ ...peer, online: true, relay: false });
    this.persistKnownPeers();
    this.emit("peer-online", merged);
  }

  private onPeerUpdate(peer: KnownPeer): void {
    const merged = this.upsertKnownPeer({ ...peer, online: true, relay: false });
    this.emit("peer-update", merged);
  }

  private onPeerOffline(peer: KnownPeer): void {
    if (this.connections.has(peer.id)) return;
    const prev = this.knownPeers.get(peer.id);
    if (prev) prev.online = false;
    this.persistKnownPeers();
    this.emit("peer-offline", peer);
  }
}
