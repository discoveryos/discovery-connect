#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DcNode } from "./node";
import { DcTui } from "./tui";
import { DcHub } from "./net/hub";
import { createRegistryFromEnv, normalizeHub } from "./net/chain";
import { loadOrCreateIdentity } from "./identity";
import { dcPaths, ensureDirs } from "./config";
import { BannerEngine, bannerStaticAnsi, BANNER_TITLE, BANNER_CREDIT } from "./banner";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let embeddedHub: DcHub | undefined;

function localAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family === "IPv4" && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

async function startEmbeddedHub(): Promise<number | undefined> {
  if (process.env.DC_HUB === "0" || process.env.DC_SERVER) return undefined;
  const port = Number(process.env.DC_HUB_PORT || 42070);
  const hub = new DcHub();
  try {
    const actual = await hub.listen(port);
    embeddedHub = hub;
    const addrs = localAddresses();
    const shown = addrs.length ? `${addrs[0]}:${actual}` : `127.0.0.1:${actual}`;
    process.env.DC_HUB_ADDR = shown;
    hub.on("server-error", () => undefined);
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.once(sig, () => void hub.close());
    }
    return actual;
  } catch {
    // Another dc already owns the hub port on this machine: fine.
    return undefined;
  }
}

/**
 * Long-running commands auto-host a hub on this machine (unless DC_HUB=0 or a
 * DC_SERVER is configured) and then join it locally, so the host itself shows
 * up in the roster that friends receive.
 */
async function bootstrapRelay(): Promise<string | undefined> {
  if (process.env.DC_SERVER) return process.env.DC_SERVER;
  if (process.env.DC_HUB === "0") return undefined;
  const actual = await startEmbeddedHub();
  const port = actual ?? Number(process.env.DC_HUB_PORT || 42070);
  return `127.0.0.1:${port}`;
}

/** Relay target for short-lived commands: explicit server, else a local hub. */
function relayTarget(): string | undefined {
  if (process.env.DC_SERVER) return process.env.DC_SERVER;
  if (process.env.DC_HUB === "0") return undefined;
  return `127.0.0.1:${Number(process.env.DC_HUB_PORT || 42070)}`;
}

function makeNode(): DcNode {
  const relay = relayTarget();
  return new DcNode(relay ? { relay } : {});
}

function usage(): void {
  // eslint-disable-next-line no-console
  console.log(`dc - Discovery-Connect

Usage:
  dc                          start the TUI (also starts a relay hub)
  dc hub [--port 42070]       run a standalone relay hub
  dc serve                    headless node (JSON events on stdout)
  dc id                       show your generated code + node id
  dc banner [--loop]          animate the sunset logo
  dc peers                    discover peers (~3s)
  dc msg <code> <text...>     send a one-shot message
  dc send <code> <file>       send a file with DCFTP
  dc group <name>             create a group (admin)
  dc join <groupId>           request to join a group
  dc chain                    show the on-chain registry status
  dc find <code>              look a code up in the on-chain registry
  dc register [host:port]     publish your code -> hub on-chain
  dc help | --help            this help
  dc --version                version

Connect across the internet:
  dc --server <host:port>     join a relay hub (or set DC_SERVER)
  DC_SERVER=1.2.3.4:42070 dc  same as --server
  # one machine runs \`dc\` (hub on 42070); share <ip>:42070 with friends

Environment:
  DC_HOME            config dir (default ~/.dc)
  DC_SERVER          relay hub address, e.g. 1.2.3.4:42070
  DC_HUB=0           do not start the embedded hub
  DC_HUB_PORT        embedded hub port (default 42070)
  DC_TCP_PORT        fixed direct TCP port (default ephemeral)
  DC_DISCOVERY_PORT  UDP LAN discovery port (default 42069)
  DC_DISCOVERY=0     disable LAN discovery
  DC_ALLOW_AGENT=1   allow peers to run the local coding agent
  DC_AGENT_CMD       agent command (default "opencode run")

On-chain registry (optional):
  DC_CHAIN_RPC       EVM JSON-RPC endpoint, e.g. https://...
  DC_CHAIN_CONTRACT  DcRegistry contract address
  DC_CHAIN_FROM      unlocked account for writes (optional)
  DC_CHAIN_HUB       default hub to publish with \`dc register\`

Examples:
  dc id
  dc --server 203.0.113.5:42070
  dc msg 86-13-kali "hey, are you there?"
  dc send 86-13-kali ./report.pdf
  dc group study-room
  DC_CHAIN_RPC=https://... DC_CHAIN_CONTRACT=0x... dc register 203.0.113.5:42070
  dc find 86-13-kali
`);
}

function version(): string {
  const candidates = [
    path.join(__dirname, "..", "..", "package.json"),
    path.join(__dirname, "..", "package.json"),
  ];
  for (const file of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
      return String(pkg.version ?? "0.1.0");
    } catch {
      /* try next */
    }
  }
  return "0.1.0";
}

function parseGlobalFlags(argv: string[]): string[] {
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--allow-agent") process.env.DC_ALLOW_AGENT = "1";
    else if (a === "--server" && argv[i + 1]) process.env.DC_SERVER = argv[++i];
    else if (a === "--no-hub") process.env.DC_HUB = "0";
    else if (a === "--home" && argv[i + 1]) process.env.DC_HOME = argv[++i];
    else if (a === "--name" && argv[i + 1]) process.env.DC_NAME = argv[++i];
    else if (a === "--code" && argv[i + 1]) process.env.DC_CODE = argv[++i];
    else rest.push(a);
  }
  return rest;
}

async function waitForPeer(node: DcNode, target: string, timeoutMs = 8000) {
  const start = Date.now();
  let lastErr: unknown;
  let lastLookup = 0;
  while (Date.now() - start < timeoutMs) {
    try {
      return node.resolvePeer(target);
    } catch (err) {
      lastErr = err;
    }
    // If an on-chain registry is configured, use it to discover the friend's
    // hub. Lookups hit the RPC, so throttle them.
    if (node.registryKind && Date.now() - lastLookup > 2000) {
      lastLookup = Date.now();
      const found = await node.lookupRegistry(target);
      if (found) return found;
    }
    await sleep(200);
  }
  throw new Error(
    `peer "${target}" not found within ${timeoutMs}ms (${(lastErr as Error)?.message ?? "discovery timeout"})`
  );
}

async function cmdTui(): Promise<void> {
  process.env.DC_LOG_TO_FILE = "1";
  const relay = await bootstrapRelay();
  const node = new DcNode(relay ? { relay } : {});
  await node.start();
  const tui = new DcTui(node);
  process.on("SIGINT", () => void tui.quit());
  process.on("SIGTERM", () => void tui.quit());
}

async function cmdHub(port: number): Promise<void> {
  if (process.env.DC_SERVER) {
    throw new Error("refusing to start a hub while DC_SERVER is set");
  }
  const hub = new DcHub();
  const actual = await hub.listen(port);
  const addrs = localAddresses();
  // eslint-disable-next-line no-console
  console.error(`[dc hub] listening on 0.0.0.0:${actual}`);
  for (const a of addrs) {
    // eslint-disable-next-line no-console
    console.error(`[dc hub]   friends: DC_SERVER=${a}:${actual} dc`);
  }
  hub.on("peer-joined", (e: any) =>
    // eslint-disable-next-line no-console
    console.error(`[dc hub] + ${e.code}`)
  );
  hub.on("peer-left", (e: any) =>
    // eslint-disable-next-line no-console
    console.error(`[dc hub] - ${e.code}`)
  );
  const shutdown = async () => {
    await hub.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await new Promise<void>(() => undefined);
}

async function cmdServe(): Promise<void> {
  const relay = await bootstrapRelay();
  const node = new DcNode(relay ? { relay } : {});
  await node.start();
  const out = (evt: string, data: Record<string, unknown> = {}) =>
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ evt, ts: Date.now(), ...data }));

  // eslint-disable-next-line no-console
  console.error(
    `[dc] serving\n  code:     ${node.code}\n  node id:  ${node.identity.id}\n  tcp port: ${node.tcpPort}\n  home:     ${node.paths.home}` +
      (node.relayServer ? `\n  server:   ${node.relayServer}` : "")
  );
  out("started", { code: node.code, id: node.identity.id, port: node.tcpPort });

  node.on("peer-online", (p: any) => out("peer-online", { code: p.code }));
  node.on("peer-offline", (p: any) => out("peer-offline", { code: p.code }));
  node.on("message", (e: any) => {
    out("message", { from: e.from.code, text: e.text, mid: e.mid });
    void node.sendRead(e.from.id, e.mid);
  });
  node.on("typing", (e: any) => out("typing", { from: e.from.code, typing: e.typing }));
  node.on("group-message", (e: any) =>
    out("group-message", { group: e.groupId, from: e.from.code, text: e.text })
  );
  node.on("file-offer", (e: any) => out("file-offer", { from: e.from.code, name: e.name, size: e.size }));
  node.on("file-done", (e: any) => out("file-done", { from: e.from.code, name: e.name, path: e.path }));
  node.on("join-request", (e: any) =>
    out("join-request", { from: e.request.from.code, group: e.group.id })
  );
  node.on("agent-request", (e: any) => out("agent-request", { from: e.info.from.code }));
  node.on("error", (err: Error) => out("error", { message: err.message }));

  const shutdown = async () => {
    await node.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function cmdPeers(): Promise<void> {
  const node = makeNode();
  await node.start();
  await sleep(2800);
  const peers = node.peers();
  if (!peers.length) {
    // eslint-disable-next-line no-console
    console.log(
      node.relayServer
        ? `no peers on ${node.relayServer} yet`
        : "no peers found yet (LAN or relay)"
    );
  } else {
    for (const p of peers) {
      const where = p.relay ? "relay" : `${p.host}:${p.port}`;
      // eslint-disable-next-line no-console
      console.log(`${p.online ? "o" : "."} ${p.code}  ${where}`);
      for (const g of p.groups ?? []) console.log(`    group ${g.id}  #${g.name}`);
    }
  }
  await node.stop();
}

async function cmdMsg(code: string, text: string): Promise<void> {
  const node = makeNode();
  await node.start();
  await waitForPeer(node, code);
  await node.sendMessage(code, text);
  // eslint-disable-next-line no-console
  console.log(`message sent to ${code}`);
  await sleep(300);
  await node.stop();
}

async function cmdSend(code: string, file: string): Promise<void> {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  const node = makeNode();
  await node.start();
  node.on("file-send-progress", (e: any) => {
    const pct = e.size ? Math.round((e.sent / e.size) * 100) : 0;
    process.stderr.write(`\r${pct}% ${e.name}   `);
  });
  await waitForPeer(node, code);
  const res = await node.sendFile(code, abs);
  process.stderr.write("\r");
  // eslint-disable-next-line no-console
  console.log(`sent ${res.name} (${res.size} bytes) to ${code}`);
  await sleep(300);
  await node.stop();
}

async function cmdGroup(name: string): Promise<void> {
  const node = makeNode();
  await node.start();
  const group = node.createGroup(name);
  // eslint-disable-next-line no-console
  console.log(`created group #${group.name}`);
  // eslint-disable-next-line no-console
  console.log(`  id:    ${group.id}`);
  // eslint-disable-next-line no-console
  console.log(`  admin: ${group.adminCode}`);
  // eslint-disable-next-line no-console
  console.log(`  share the id so others can /join ${group.id}`);
  await sleep(300);
  await node.stop();
}

async function cmdJoin(groupId: string): Promise<void> {
  const node = makeNode();
  await node.start();
  await sleep(2200); // let discovery see the admin's advertised groups
  const res = await node.requestJoinGroup(groupId);
  if (res.approved) {
    // eslint-disable-next-line no-console
    console.log(`joined #${res.group?.name} (${groupId})`);
  } else {
    // eslint-disable-next-line no-console
    console.log(`join failed: ${res.reason ?? "denied"}`);
  }
  await node.stop();
}

async function cmdBanner(loop: boolean): Promise<void> {
  const engine = new BannerEngine();
  const draw = () => {
    process.stdout.write("\x1b[?25l\x1b[2J\x1b[H");
    process.stdout.write(engine.frameAnsi() + "\n\n");
    process.stdout.write(`\x1b[1m${BANNER_TITLE}\x1b[0m\n`);
    process.stdout.write(`\x1b[2m${BANNER_CREDIT}\x1b[0m\n`);
  };
  if (!loop) {
    const timer = setInterval(() => {
      engine.step();
      draw();
    }, 110);
    await sleep(2400);
    clearInterval(timer);
    process.stdout.write("\x1b[2J\x1b[H" + bannerStaticAnsi() + "\n\n");
    process.stdout.write(`\x1b[1m${BANNER_TITLE}\x1b[0m\n\x1b[2m${BANNER_CREDIT}\x1b[0m\n\x1b[?25h`);
    return;
  }
  const timer = setInterval(() => {
    engine.step();
    draw();
  }, 110);
  const stop = () => {
    clearInterval(timer);
    process.stdout.write("\x1b[?25h\n");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function cmdChain(): Promise<void> {
  const reg = createRegistryFromEnv();
  const me = loadOrCreateIdentity();
  if (!reg) {
    // eslint-disable-next-line no-console
    console.log("chain registry: off");
    // eslint-disable-next-line no-console
    console.log("  set DC_CHAIN_RPC and DC_CHAIN_CONTRACT to enable it");
    return;
  }
  // eslint-disable-next-line no-console
  console.log("chain registry: evm");
  // eslint-disable-next-line no-console
  console.log(`  rpc:       ${process.env.DC_CHAIN_RPC}`);
  // eslint-disable-next-line no-console
  console.log(`  contract:  ${process.env.DC_CHAIN_CONTRACT}`);
  try {
    const entry = await reg.lookup(me.code);
    if (!entry) {
      // eslint-disable-next-line no-console
      console.log(`  your code: ${me.code} (not registered)`);
      // eslint-disable-next-line no-console
      console.log("  publish:   dc register <host:port>");
    } else {
      // eslint-disable-next-line no-console
      console.log(`  your code: ${me.code} -> ${entry.hub}${entry.name ? ` (${entry.name})` : ""}`);
      if (entry.updatedAt) {
        // eslint-disable-next-line no-console
        console.log(`  updated:   ${new Date(entry.updatedAt).toLocaleString()}`);
      }
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.log(`  lookup failed: ${(err as Error).message}`);
  }
}

async function cmdFind(code: string): Promise<void> {
  const reg = createRegistryFromEnv();
  if (!reg) {
    throw new Error("chain registry not configured (set DC_CHAIN_RPC and DC_CHAIN_CONTRACT)");
  }
  const entry = await reg.lookup(code);
  if (!entry) {
    // eslint-disable-next-line no-console
    console.log(`no registry entry for ${code}`);
    return;
  }
  // eslint-disable-next-line no-console
  console.log(`${entry.code}${entry.name ? `  (${entry.name})` : ""}`);
  // eslint-disable-next-line no-console
  console.log(`  hub:     ${entry.hub}`);
  if (entry.updatedAt) {
    // eslint-disable-next-line no-console
    console.log(`  updated: ${new Date(entry.updatedAt).toLocaleString()}`);
  }
  if (entry.owner) {
    // eslint-disable-next-line no-console
    console.log(`  owner:   ${entry.owner}`);
  }
}

async function cmdRegister(hubArg?: string): Promise<void> {
  const reg = createRegistryFromEnv();
  if (!reg) {
    throw new Error("chain registry not configured (set DC_CHAIN_RPC and DC_CHAIN_CONTRACT)");
  }
  const me = loadOrCreateIdentity();
  const hub =
    normalizeHub(hubArg) ??
    normalizeHub(process.env.DC_CHAIN_HUB) ??
    normalizeHub(process.env.DC_SERVER) ??
    normalizeHub(process.env.DC_HUB_ADDR);
  if (!hub) {
    throw new Error("usage: dc register <host:port>   (or set DC_CHAIN_HUB / DC_HUB_ADDR)");
  }
  const res = await reg.publish({ code: me.code, name: me.name, hub });
  // eslint-disable-next-line no-console
  console.log(`registered ${me.code} -> ${hub}`);
  if (res.tx) {
    // eslint-disable-next-line no-console
    console.log(`  tx: ${res.tx}`);
  }
}

async function main(): Promise<void> {
  const raw = parseGlobalFlags(process.argv.slice(2));

  if (raw.includes("--help") || raw.includes("-h")) {
    usage();
    return;
  }
  if (raw.includes("--version") || raw.includes("-V")) {
    // eslint-disable-next-line no-console
    console.log(`dc ${version()}`);
    return;
  }

  const hasCommand = Boolean(raw[0] && !raw[0].startsWith("-"));
  const cmd = hasCommand ? raw[0] : "tui";
  const args = hasCommand ? raw.slice(1) : raw;

  switch (cmd) {
    case "tui":
      await cmdTui();
      break;
    case "hub": {
      const pIdx = args.indexOf("--port");
      const port = pIdx >= 0 ? Number(args[pIdx + 1]) || 42070 : Number(process.env.DC_HUB_PORT || 42070);
      await cmdHub(port);
      break;
    }
    case "serve":
      await cmdServe();
      break;
    case "id": {
      ensureDirs(dcPaths());
      const id = loadOrCreateIdentity();
      // eslint-disable-next-line no-console
      console.log(`code:     ${id.code}`);
      // eslint-disable-next-line no-console
      console.log(`node id:  ${id.id}`);
      // eslint-disable-next-line no-console
      console.log(`name:     ${id.name}`);
      // eslint-disable-next-line no-console
      console.log(`home:     ${dcPaths().home}`);
      break;
    }
    case "banner":
      await cmdBanner(args.includes("--loop"));
      break;
    case "peers":
      await cmdPeers();
      break;
    case "msg": {
      const code = args[0];
      const text = args.slice(1).join(" ");
      if (!code || !text) throw new Error("usage: dc msg <code> <text...>");
      await cmdMsg(code, text);
      break;
    }
    case "send": {
      const code = args[0];
      const file = args[1];
      if (!code || !file) throw new Error("usage: dc send <code> <file>");
      await cmdSend(code, file);
      break;
    }
    case "group": {
      const name = args.join(" ");
      if (!name) throw new Error("usage: dc group <name>");
      await cmdGroup(name);
      break;
    }
    case "join": {
      const id = args[0];
      if (!id) throw new Error("usage: dc join <groupId>");
      await cmdJoin(id);
      break;
    }
    case "chain":
      await cmdChain();
      break;
    case "find": {
      const code = args[0];
      if (!code) throw new Error("usage: dc find <code>");
      await cmdFind(code);
      break;
    }
    case "register":
      await cmdRegister(args[0]);
      break;
    case "help":
    case "--help":
    case "-h":
      usage();
      break;
    case "--version":
    case "-V":
    case "version":
      // eslint-disable-next-line no-console
      console.log(`dc ${version()}`);
      break;
    default:
      // eslint-disable-next-line no-console
      console.error(`unknown command: ${cmd}\n`);
      usage();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`dc: ${(err as Error).message}`);
  process.exit(1);
});
