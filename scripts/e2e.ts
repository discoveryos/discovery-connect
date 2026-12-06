/**
 * End-to-end test for Discovery-Connect.
 * Boots two independent DcNode instances (separate homes/identities) on the
 * same host and exercises: discovery, chat, typing, read receipts, DCFTP,
 * groups (join approval + relay), and the agent bridge.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DcNode } from "../src/node";
import { DcHub } from "../src/net/hub";
import { HistoryStore } from "../src/history";
import { encodeResolveResult, EvmRegistry, RegistryEntry } from "../src/net/chain";
import type { Identity } from "../src/types";

function mkIdentity(code: string, name: string): Identity {
  return { id: crypto.randomUUID(), code, name, createdAt: Date.now() };
}

function assert(cond: unknown, message: string): void {
  if (!cond) throw new Error(`ASSERT FAILED: ${message}`);
}

async function waitFor(cond: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`TIMEOUT waiting for: ${label}`);
}

function once<T = any>(emitter: any, event: string, timeoutMs = 6000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEvent);
      reject(new Error(`timeout waiting for event "${event}"`));
    }, timeoutMs);
    const onEvent = (payload: T) => {
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolve(payload);
    };
    emitter.once(event, onEvent);
  });
}

async function main(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dc-e2e-"));
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (...a: unknown[]) => console.error("[warn]", ...a),
    error: (...a: unknown[]) => console.error("[error]", ...a),
  };

  const A = new DcNode({
    identity: mkIdentity("11-11-alpha", "alpha"),
    home: path.join(tmp, "a"),
    discovery: true,
    allowAgent: true,
    agentCommand: "echo",
    logger,
  });
  const B = new DcNode({
    identity: mkIdentity("22-22-beta", "beta"),
    home: path.join(tmp, "b"),
    discovery: true,
    allowAgent: true,
    agentCommand: "echo",
    logger,
  });

  const results: string[] = [];
  const ok = (label: string) => {
    results.push(label);
    // eslint-disable-next-line no-console
    console.log(`  ✓ ${label}`);
  };

  try {
    await A.start();
    await B.start();
    ok(`servers up (A:${A.tcpPort} B:${B.tcpPort})`);

    await waitFor(
      () => A.peers().some((p) => p.id === B.identity.id && p.online),
      9000,
      "A discovers B"
    );
    await waitFor(
      () => B.peers().some((p) => p.id === A.identity.id && p.online),
      9000,
      "B discovers A"
    );
    ok("UDP multicast discovery (both directions)");

    // ---- chat + typing + read receipt
    const incoming = once(B, "message");
    await A.sendMessage(B.identity.code, "hello from alpha", "mid-chat-1");
    const msg = await incoming;
    assert(msg.text === "hello from alpha", "chat text");
    assert(msg.mid === "mid-chat-1", "chat message id");
    assert(msg.from.code === A.identity.code, "chat sender");
    ok("1:1 chat message");

    const typing = once(B, "typing");
    await A.sendTyping(B.identity.code, true);
    const t = await typing;
    assert(t.typing === true && t.from.code === A.identity.code, "typing frame");
    ok("typing indicator frame");

    const readEvent = once(A, "message-read");
    await B.sendRead(A.identity.id, msg.mid);
    const rr = await readEvent;
    assert(rr.mid === "mid-chat-1", "read receipt mid");
    ok("read receipt (message seen)");

    // ---- DCFTP file transfer
    const payload = crypto.randomBytes(512 * 1024 + 123);
    const srcFile = path.join(tmp, "payload.bin");
    fs.writeFileSync(srcFile, payload);
    const fileDone = once(B, "file-done");
    await A.sendFile(B.identity.code, srcFile);
    const recv = await fileDone;
    const received = fs.readFileSync(recv.path);
    assert(recv.name === "payload.bin", "file name");
    assert(received.length === payload.length, "file size");
    assert(crypto.createHash("sha256").update(received).digest("hex") ===
      crypto.createHash("sha256").update(payload).digest("hex"), "file checksum");
    ok("DCFTP file transfer with SHA-256 verification");

    // ---- groups
    const group = A.createGroup("study-room");
    await waitFor(
      () =>
        B.peers().some(
          (p) => p.id === A.identity.id && (p.groups ?? []).some((g) => g.id === group.id)
        ),
      7000,
      "B discovers advertised group"
    );
    ok("group advertised over discovery");

    const joinReq = once(A, "join-request");
    const joinResultP = B.requestJoinGroup(group.id);
    const jr = await joinReq;
    assert(jr.request.from.code === B.identity.code, "join requester");
    A.approvePending(0);
    const joinResult = await joinResultP;
    assert(joinResult.approved, "join approved");
    assert(joinResult.group?.members.some((m) => m.id === B.identity.id), "B is a member");
    ok("group join request + admin approval");

    const groupMsgB = once(B, "group-message");
    await A.sendGroupMessage(group.id, "welcome to study-room");
    const g1 = await groupMsgB;
    assert(g1.text === "welcome to study-room" && g1.from.code === A.identity.code, "group msg A->B");
    ok("group message admin -> member (relayed)");

    const groupMsgA = once(A, "group-message");
    await B.sendGroupMessage(group.id, "thanks!");
    const g2 = await groupMsgA;
    assert(g2.text === "thanks!" && g2.from.code === B.identity.code, "group msg B->A");
    ok("group message member -> admin");

    const groupTyping = once(B, "group-typing");
    await A.sendGroupTyping(group.id, true);
    const gt = await groupTyping;
    assert(gt.typing === true, "group typing relay");
    ok("group typing indicator relayed");

    // ---- agent bridge
    const agentReq = once(A, "agent-request");
    const agentDone = once(B, "agent-done", 10000);
    await B.requestAgent(A.identity.code, "hello-agent");
    const ar = await agentReq;
    assert(ar.info.from.code === B.identity.code, "agent requester");
    A.approvePending(0);
    const done = await agentDone;
    assert(String(done.output).includes("hello-agent"), "agent output streamed back");
    ok("coding-agent request, approval, and streamed output");

    // ---- relay hub (server mode, no LAN discovery)
    const hub = new DcHub();
    const hubPort = await hub.listen(0);
    ok(`relay hub listening on :${hubPort}`);

    const C = new DcNode({
      identity: mkIdentity("33-33-gamma", "gamma"),
      home: path.join(tmp, "c"),
      discovery: false,
      relay: `127.0.0.1:${hubPort}`,
      logger,
    });
    const D = new DcNode({
      identity: mkIdentity("44-44-delta", "delta"),
      home: path.join(tmp, "d"),
      discovery: false,
      relay: `127.0.0.1:${hubPort}`,
      logger,
    });
    try {
      await C.start();
      await D.start();
      await waitFor(
        () => C.peers().some((p) => p.id === D.identity.id && p.online && p.relay),
        9000,
        "C sees D via relay"
      );
      await waitFor(
        () => D.peers().some((p) => p.id === C.identity.id && p.online && p.relay),
        9000,
        "D sees C via relay"
      );
      ok("relay presence (both directions)");

      const relayMsg = once(D, "message");
      await C.sendMessage(D.identity.code, "hello through the hub");
      const rm = await relayMsg;
      assert(rm.text === "hello through the hub" && rm.from.code === C.identity.code, "relay message");
      ok("relay message C -> D");
    } finally {
      await C.stop().catch(() => undefined);
      await D.stop().catch(() => undefined);
      await hub.close().catch(() => undefined);
    }

    // ---- on-chain registry: discover a peer's hub, then chat over the relay
    const chainHub = new DcHub();
    const chainHubPort = await chainHub.listen(0);
    const entry: RegistryEntry = {
      code: "55-55-epsilon",
      name: "epsilon",
      hub: `127.0.0.1:${chainHubPort}`,
      updatedAt: Date.now(),
      owner: "0x" + "11".repeat(20),
    };

    // Minimal JSON-RPC node: answers eth_call for the registered code.
    const rpc = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body);
        const reply = (result: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        };
        if (msg.method !== "eth_call") {
          res.end(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { message: "unsupported" } })
          );
          return;
        }
        const hex = String(msg.params[0].data).replace(/^0x/, "");
        const args = hex.slice(8);
        const off = Number(BigInt("0x" + args.slice(0, 64)));
        const len = Number(BigInt("0x" + args.slice(off * 2, off * 2 + 64)));
        const code = Buffer.from(
          args.slice(off * 2 + 64, off * 2 + 64 + len * 2),
          "hex"
        ).toString("utf8");
        reply(code === entry.code ? encodeResolveResult(entry) : "0x");
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    const rpcPort = (rpc.address() as { port: number }).port;
    const registry = new EvmRegistry({
      rpc: `http://127.0.0.1:${rpcPort}`,
      contract: "0x" + "22".repeat(20),
      logger,
    });

    const E = new DcNode({
      identity: mkIdentity("55-55-epsilon", "epsilon"),
      home: path.join(tmp, "e"),
      discovery: false,
      relay: `127.0.0.1:${chainHubPort}`,
      logger,
    });
    // F starts with no knowledge of the hub; the registry must tell it where.
    const F = new DcNode({
      identity: mkIdentity("66-66-zeta", "zeta"),
      home: path.join(tmp, "f"),
      discovery: false,
      registry,
      logger,
    });
    try {
      await E.start();
      await F.start();
      const found = await F.lookupRegistry(E.identity.code);
      assert(found?.id === E.identity.id, "registry lookup resolves epsilon via its hub");
      ok("on-chain registry resolves code -> hub");

      const regMsg = once(E, "message");
      await F.sendMessage(E.identity.code, "hello via on-chain discovery");
      const rm2 = await regMsg;
      assert(
        rm2.text === "hello via on-chain discovery" && rm2.from.code === F.identity.code,
        "registry-discovered message"
      );
      ok("message delivered via registry-discovered hub");
    } finally {
      await E.stop().catch(() => undefined);
      await F.stop().catch(() => undefined);
      await new Promise<void>((resolve) => rpc.close(() => resolve()));
      await chainHub.close().catch(() => undefined);
    }

    // ---- persistent chat history
    const historyFile = path.join(tmp, "history", "history.json");
    const store = new HistoryStore(historyFile);
    const savedAt = Date.now();
    const convs = [
      {
        key: A.identity.id,
        kind: "peer" as const,
        title: B.identity.code,
        code: B.identity.code,
        messages: [
          {
            id: "m1",
            dir: "in" as const,
            label: B.identity.code,
            text: "old hello",
            ts: savedAt - 2000,
          },
          {
            id: "m2",
            dir: "sys" as const,
            label: "",
            text: "system line should not persist",
            ts: savedAt - 1500,
          },
          {
            id: "m3",
            mid: "mid-3",
            dir: "out" as const,
            label: "me",
            text: "old reply",
            ts: savedAt - 1000,
            status: "seen" as const,
          },
        ],
      },
    ];
    assert(store.save(convs), "history save succeeds");
    assert(fs.existsSync(historyFile), "history file written");

    const loaded = new HistoryStore(historyFile).load();
    assert(loaded.length === 1, "history conversation round-trips");
    assert(loaded[0].messages.length === 2, "system lines filtered from history");
    assert(loaded[0].messages[0].text === "old hello", "incoming history text");
    assert(loaded[0].messages[1].status === "seen", "outgoing history status");
    ok("history round-trip + system-line filtering");

    const debounced = new HistoryStore(historyFile);
    debounced.scheduleSave(convs, 60_000);
    debounced.flush();
    assert(debounced.load().length === 1, "flush writes immediately");
    ok("history flush persists before quit");

    fs.writeFileSync(historyFile, "{not json", "utf8");
    assert(new HistoryStore(historyFile).load().length === 0, "corrupt history tolerated");
    fs.writeFileSync(historyFile, JSON.stringify({ version: 1, conversations: [{ key: "" }] }));
    assert(new HistoryStore(historyFile).load().length === 0, "invalid history entries dropped");
    ok("corrupt history is tolerated");

    const limited = new HistoryStore(historyFile, 2);
    limited.save([
      {
        ...convs[0],
        messages: [1, 2, 3, 4].map((n) => ({
          id: `t${n}`,
          dir: "out" as const,
          label: "me",
          text: `msg ${n}`,
          ts: savedAt + n,
        })),
      },
    ]);
    const kept = new HistoryStore(historyFile).load()[0].messages;
    assert(kept.length === 2 && kept[1].text === "msg 4", "history keeps newest messages");
    ok("history keeps newest messages within the limit");

    // eslint-disable-next-line no-console
    console.log(`\nALL ${results.length} E2E CHECKS PASSED`);
  } finally {
    await A.stop().catch(() => undefined);
    await B.stop().catch(() => undefined);
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("\nE2E FAILED:", (err as Error).message);
  process.exit(1);
});
