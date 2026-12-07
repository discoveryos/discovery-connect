import blessed from "blessed";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import type { DcNode, PendingItem } from "./node";
import type { Group, KnownPeer, Member } from "./types";
import { HistoryStore } from "./history";
import {
  BannerEngine,
  bannerStaticTags,
  pickLogoTier,
  logoLinesForTier,
  logoWidth,
  BANNER_TITLE,
  BANNER_CREDIT,
  type LogoTier,
} from "./banner";

type Dir = "in" | "out" | "sys" | "agent";

interface UiMessage {
  id: string;
  mid?: string;
  dir: Dir;
  label: string;
  text: string;
  ts: number;
  status?: "sent" | "seen";
  readSent?: boolean;
}

interface Conversation {
  key: string; // peer node id or group id
  kind: "peer" | "group";
  title: string;
  code: string;
  messages: UiMessage[];
  unread: number;
  typing: number; // expiry timestamp
  typingLabel?: string;
}

interface Entry {
  kind: "peer" | "group" | "header";
  id?: string;
}

const SPINNER = ["|", "/", "-", "\\"];

function lastMessageTs(conv: { messages: Array<{ ts: number }> }): number {
  let ts = 0;
  for (const m of conv.messages) if (m.ts > ts) ts = m.ts;
  return ts;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

function escapeTags(s: string): string {
  const anyB = blessed as unknown as { escape?: (v: string) => string };
  if (typeof anyB.escape === "function") return anyB.escape(s);
  return s.replace(/\{/g, "{open}").replace(/\}/g, "{close}");
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function visibleLen(s: string): number {
  return s.replace(/\{[^}]*\}/g, "").length;
}

function wrapRaw(text: string, width: number): string[] {
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (rawLine.length <= width) {
      out.push(rawLine);
      continue;
    }
    let cur = "";
    for (const word of rawLine.split(/(\s+)/)) {
      if ((cur + word).length > width && cur.trim()) {
        out.push(cur.replace(/\s+$/, ""));
        cur = word.replace(/^\s+/, "");
      } else {
        cur += word;
      }
      while (cur.length > width) {
        out.push(cur.slice(0, width));
        cur = cur.slice(width);
      }
    }
    out.push(cur);
  }
  return out.length ? out : [""];
}

const HELP = [
  "{bold}Commands{/}",
  "  /help                 this help",
  "  /id                   show your generated code + node id",
  "  /peers                list discovered peers",
  "  /discover             list groups advertised on the network",
  "  /server <host:port>   connect to a relay hub",
  "  /hub                  show this machine's hub address",
  "  /chain                show the on-chain registry status",
  "  /find <code>          find a peer via the on-chain registry",
  "  /publish [hub]        publish your code -> hub on-chain",
  "  /chat <code>          open a conversation (or pick with Tab)",
  "  /msg <code> <text>    send a one-off message",
  "  /file <path>          send a file (DCFTP) to the active peer",
  "  /group <name>         create a group you administer",
  "  /groups               list your groups",
  "  /join <groupId>       request to join a group",
  "  /leave <groupId>      leave a group",
  "  /requests             list pending join/agent requests",
  "  /approve <n>          approve pending request n",
  "  /deny <n>             deny pending request n",
  "  /agent <prompt>       ask the active peer to run a coding agent",
  "  /localagent <prompt>  run opencode locally",
  "  /clear                clear the active chat + its saved history",
  "  /quit                 exit",
].join("\n");

export class DcTui {
  private screen: any;
  private header: any;
  private contacts: any;
  private chat: any;
  private input: any;
  private typingBar: any;
  private footer: any;
  private splash: any = null;

  private banner = new BannerEngine();
  private logoTier: LogoTier = "small";
  private convs = new Map<string, Conversation>();
  private entries: Entry[] = [];
  private global: UiMessage[] = [];
  private activeKey: string | null = null;
  private focusArea: "contacts" | "input" = "input";

  private spinnerIndex = 0;
  private hadTyping = false;
  private lastTypingSent = 0;
  private typingTimer?: NodeJS.Timeout;
  private spinnerTimer?: NodeJS.Timeout;
  private splashTimer?: NodeJS.Timeout;
  private lastClock = "";
  private statusText = "";
  private lastProgress = 0;
  private chatFollow = true;
  private quitting = false;

  private agentMsgs = new Map<string, { msg: UiMessage; convKey: string | null }>();
  private history: HistoryStore;

  constructor(private node: DcNode) {
    this.history = new HistoryStore(this.node.paths.history);
    process.once("exit", () => this.history.flush());

    this.build();
    this.wireNode();
    this.setupKeys();
    this.loadHistory();
    this.syncGroups(this.node.groups());
    this.refreshContacts();
    this.renderChat();
    this.updateHeader();
    this.updateFooter();
    this.screen.render();
    this.showSplash();
    this.spinnerTimer = setInterval(() => this.tick(), 130);
  }

  // ------------------------------------------------------------------- layout

  private build(): void {
    this.screen = blessed.screen({
      smartCSR: true,
      fullUnicode: true,
      title: "dc - discovery-connect",
      dockBorders: true,
      autoPadding: true,
    });

    this.header = blessed.box({
      parent: this.screen,
      top: 0,
      left: 0,
      right: 0,
      height: 1,
      tags: true,
      style: { fg: "white", bg: "blue" },
      content: "",
    });

    this.contacts = blessed.list({
      parent: this.screen,
      top: 1,
      left: 0,
      width: 34,
      bottom: 3,
      tags: true,
      keys: true,
      vi: true,
      mouse: true,
      border: { type: "line" },
      label: " Peers & Groups ",
      padding: { left: 1, right: 1 },
      scrollbar: { ch: " " },
      style: {
        border: { fg: "cyan" },
        selected: { bg: "blue", fg: "white" },
        item: { fg: "white" },
      },
    });

    this.chat = blessed.box({
      parent: this.screen,
      top: 1,
      left: 34,
      right: 0,
      bottom: 3,
      tags: true,
      scrollable: true,
      alwaysScroll: true,
      mouse: true,
      keys: true,
      vi: true,
      border: { type: "line" },
      label: " Chat ",
      padding: { left: 1, right: 1 },
      scrollbar: {
        ch: " ",
        style: { bg: "cyan" },
        track: { ch: " ", style: { bg: "black" } },
      },
      style: { border: { fg: "cyan" }, label: { fg: "cyan" } },
    });

    this.input = blessed.textbox({
      parent: this.screen,
      bottom: 2,
      left: 0,
      right: 0,
      height: 3,
      inputOnFocus: true,
      keys: true,
      tags: false,
      border: { type: "line" },
      label: " Message ",
      padding: { left: 1, right: 1 },
      style: {
        fg: "white",
        bg: "black",
        border: { fg: "gray" },
        label: { fg: "cyan" },
      },
    });

    this.footer = blessed.box({
      parent: this.screen,
      bottom: 0,
      left: 0,
      right: 0,
      height: 2,
      tags: true,
      style: { fg: "gray" },
      content: "",
    });

    // Dedicated typing box, sits between the chat and the input line.
    this.typingBar = blessed.box({
      parent: this.screen,
      bottom: 3,
      left: 0,
      right: 0,
      height: 1,
      tags: true,
      style: { fg: "magenta", bg: "black" },
      content: "",
    });

    this.logoTier = pickLogoTier(
      Number(this.screen.width) || 80,
      Number(this.screen.height) || 24
    );
    this.banner.setTier(this.logoTier);
    this.applyLayout();

    this.screen.on("resize", () => {
      this.dismissSplash();
      this.applyLayout();
      this.renderChat();
      this.refreshContacts();
      this.screen.render();
    });
  }

  /** Responsive pane sizing: keeps the chat readable on narrow terminals. */
  private applyLayout(): void {
    const W = Number(this.screen.width) || 80;
    const H = Number(this.screen.height) || 24;
    this.logoTier = pickLogoTier(W, H);
    this.banner.setTier(this.logoTier);

    const hideContacts = W < 52;
    if (hideContacts) {
      this.contacts.hidden = true;
      this.chat.left = 0;
    } else {
      this.contacts.hidden = false;
      const cw = Math.max(20, Math.min(34, Math.floor(W * 0.28)));
      this.contacts.width = cw;
      this.chat.left = cw;
    }
    this.chat.right = 0;

    if (H < 18) {
      this.footer.height = 1;
      this.input.bottom = 1;
      this.typingBar.bottom = 4;
      this.chat.bottom = 5;
      this.contacts.bottom = 5;
    } else {
      this.footer.height = 2;
      this.input.bottom = 2;
      this.typingBar.bottom = 5;
      this.chat.bottom = 6;
      this.contacts.bottom = 6;
    }
    this.screen.realloc();
  }

  private showSplash(): void {
    const W = Number(this.screen.width) || 80;
    const H = Number(this.screen.height) || 24;
    this.logoTier = pickLogoTier(W, H);
    this.banner.setTier(this.logoTier);
    const tier = this.logoTier;
    const artW = logoWidth(tier);
    const artH = logoLinesForTier(tier).length;

    // Fit the splash to the terminal; never let it overflow small screens.
    const boxW = Math.max(24, Math.min(W - 2, artW + 6));
    const innerW = boxW - 4;
    const showTitle = innerW >= 20 && H >= 12;
    const showCredit = innerW >= 44 && H >= 16;
    const title = tier === "large" ? BANNER_TITLE : "DC";
    const chrome = (showTitle ? 2 : 0) + (showCredit ? 1 : 0);
    const boxH = Math.max(6, Math.min(H - 2, artH + chrome + 3));

    this.splash = blessed.box({
      parent: this.screen,
      top: "center",
      left: "center",
      width: boxW,
      height: boxH,
      tags: true,
      border: { type: "line" },
      style: { border: { fg: "#ff9966" }, bg: "black" },
      content: "",
    });

    const render = () => {
      if (!this.splash) return;
      const lines: string[] = [this.centerBlock(this.banner.frameTags(), innerW)];
      if (showTitle) lines.push("", `{bold}{#ff9966-fg}${title}{/}`);
      if (showCredit) lines.push(`{gray-fg}${BANNER_CREDIT}{/}`);
      this.splash.setContent(lines.join("\n"));
      this.screen.render();
    };
    render();
    this.splashTimer = setInterval(() => {
      this.banner.step();
      render();
    }, 90);

    const done = () => this.dismissSplash();
    setTimeout(done, 1700);
    this.screen.once("keypress", done);
  }

  private dismissSplash(): void {
    if (this.splashTimer) {
      clearInterval(this.splashTimer);
      this.splashTimer = undefined;
    }
    if (this.splash) {
      this.splash.destroy();
      this.splash = null;
      this.screen.render();
    }
  }

  private setupKeys(): void {
    this.screen.key(["C-c"], () => void this.quit());
    this.screen.key(["tab"], () => this.toggleFocus());
    this.screen.key(["escape"], () => this.focusContacts());
    this.screen.key(["pageup"], () => this.scrollChat(-1));
    this.screen.key(["pagedown"], () => this.scrollChat(1));
    this.screen.key(["C-home"], () => this.scrollChatTo(0));
    this.screen.key(["C-end"], () => this.scrollChatTo(1));

    // Blessed's built-in wheel handlers run first, then these keep our
    // follow-the-tail state in sync with the new scroll position.
    this.chat.on("wheelup", () => {
      this.chatFollow = false;
      this.screen.render();
    });
    this.chat.on("wheeldown", () => {
      this.chatFollow = this.chatAtBottom();
      this.screen.render();
    });

    this.input.on("submit", (value: string) => this.onSubmit(value || ""));
    this.input.on("keypress", (ch: string, key: any) => this.onInputKey(ch, key));
    this.contacts.on("select", (_item: any, index: number) => this.onSelect(index));
  }

  private chatAtBottom(): boolean {
    const perc = this.chat.getScrollPerc(true);
    return perc < 0 || perc >= 99;
  }

  /** Scroll the chat pane by whole pages (negative = up). */
  private scrollChat(pages: number): void {
    const height = Math.max(1, (Number(this.chat.height) || 10) - 2);
    this.chat.scroll(pages * height);
    this.chatFollow = this.chatAtBottom();
    this.screen.render();
  }

  private scrollChatTo(perc: number): void {
    this.chat.setScrollPerc(perc);
    this.chatFollow = this.chatAtBottom();
    this.screen.render();
  }

  private toggleFocus(): void {
    if (this.focusArea === "input") this.focusContacts();
    else this.focusInput();
  }

  private focusContacts(): void {
    this.focusArea = "contacts";
    this.contacts.focus();
    this.screen.render();
  }

  private focusInput(): void {
    this.focusArea = "input";
    this.input.focus();
    this.screen.render();
  }

  // --------------------------------------------------------------- node wiring

  private wireNode(): void {
    const n = this.node;
    n.on("peer-online", (p: any) => {
      this.refreshContacts();
      this.updateHeader();
      if (p?.id) this.retryReadReceipts(p.id);
    });
    n.on("peer-update", () => this.refreshContacts());
    n.on("peer-offline", () => {
      this.refreshContacts();
      this.updateHeader();
    });
    n.on("peer-connected", (p: any) => {
      this.refreshContacts();
      this.updateHeader();
      if (p?.id) this.retryReadReceipts(p.id);
    });
    n.on("peer-disconnected", () => {
      this.refreshContacts();
      this.updateHeader();
    });
    n.on("relay-connecting", () => {
      this.updateHeader();
      this.renderChat();
    });
    n.on("relay-offline", () => {
      this.updateHeader();
      this.renderChat();
      this.refreshContacts();
    });

    n.on("message", (e: any) => this.onIncomingMessage(e));
    n.on("message-read", (e: any) => this.onReadReceipt(e));
    n.on("typing", (e: any) => this.onTyping(e.from, Boolean(e.typing)));
    n.on("group-typing", (e: any) => this.onGroupTyping(e));
    n.on("group-message", (e: any) => this.onGroupMessage(e));
    n.on("groups-changed", (groups: Group[]) => this.syncGroups(groups));
    n.on("join-request", (e: any) => this.onJoinRequest(e));
    n.on("join-response", (e: any) => this.onJoinResponse(e));
    n.on("pending-changed", () => {
      this.updateHeader();
      this.updateFooter();
    });

    n.on("agent-sent", (e: any) => this.onAgentSent(e));
    n.on("agent-output", (e: any) => this.onAgentOutput(e));
    n.on("agent-done", (e: any) => this.onAgentDone(e));
    n.on("agent-error", (e: any) => this.onAgentError(e));

    n.on("file-send-progress", (e: any) => this.onFileProgress(e, "up"));
    n.on("file-progress", (e: any) => this.onFileProgress(e, "down"));
    n.on("file-sent", (e: any) => {
      this.statusText = "";
      this.system(`^ sent ${e.name} to ${e.to.code}`);
    });
    n.on("file-done", (e: any) => {
      this.statusText = "";
      this.system(`v received ${e.name} -> ${e.path}`);
    });
    n.on("file-error", (e: any) => {
      this.statusText = "";
      this.system(`file error (${e.name}): ${e.error}`);
    });
  }

  // ------------------------------------------------------------------ loop

  private tick(): void {
    this.spinnerIndex++;
    const now = Date.now();
    let anyTyping = false;
    for (const conv of this.convs.values()) {
      if (conv.typing > now) anyTyping = true;
    }
    if (anyTyping || this.hadTyping) {
      this.refreshContacts();
      this.hadTyping = anyTyping;
      // Animate the spinner in the chat pane too, not just the peer list.
      this.renderChat();
    }
    // Keep the "scanning LAN" spinner alive while nobody is known.
    if (this.node.peers().length === 0) this.refreshContacts();
    this.refreshTypingBar();
    const clock = new Date().toLocaleTimeString();
    if (clock !== this.lastClock) {
      this.lastClock = clock;
      this.updateHeader();
    }
    this.updateFooter();
    this.screen.render();
  }

  private spinner(): string {
    return SPINNER[this.spinnerIndex % SPINNER.length];
  }

  // --------------------------------------------------------------- conversations

  private peerToMember(p: KnownPeer): Member {
    return { id: p.id, code: p.code, name: p.name };
  }

  private ensurePeerConv(member: Member): Conversation {
    let conv = this.convs.get(member.id);
    if (!conv) {
      conv = {
        key: member.id,
        kind: "peer",
        title: member.code,
        code: member.code,
        messages: [],
        unread: 0,
        typing: 0,
      };
      this.convs.set(member.id, conv);
    } else {
      conv.title = member.code;
      conv.code = member.code;
    }
    return conv;
  }

  private ensureGroupConv(groupId: string, name: string): Conversation {
    let conv = this.convs.get(groupId);
    if (!conv) {
      conv = {
        key: groupId,
        kind: "group",
        title: `#${name}`,
        code: groupId,
        messages: [],
        unread: 0,
        typing: 0,
      };
      this.convs.set(groupId, conv);
    } else {
      conv.title = `#${name}`;
    }
    return conv;
  }

  private loadHistory(): void {
    for (const saved of this.history.load()) {
      if (this.convs.has(saved.key)) continue;
      this.convs.set(saved.key, {
        key: saved.key,
        kind: saved.kind,
        title: saved.title,
        code: saved.code,
        // Opening old history should not re-send read receipts.
        messages: saved.messages.map((m) =>
          m.dir === "in" ? { ...m, readSent: true } : m
        ),
        unread: 0,
        typing: 0,
      });
    }
  }

  private scheduleHistorySave(): void {
    this.history.scheduleSave(
      [...this.convs.values()].map((c) => ({
        key: c.key,
        kind: c.kind,
        title: c.title,
        code: c.code,
        messages: c.messages,
      }))
    );
  }

  private activeConv(): Conversation | undefined {
    return this.activeKey ? this.convs.get(this.activeKey) : undefined;
  }

  private activate(key: string): void {
    this.activeKey = key;
    this.chatFollow = true;
    const conv = this.convs.get(key);
    if (conv) {
      conv.unread = 0;
      for (const m of conv.messages) if (m.dir === "in") this.markRead(conv, m);
    }
    this.refreshContacts();
    this.renderChat();
    this.updateHeader();
  }

  private markRead(conv: Conversation, msg: UiMessage): void {
    if (msg.dir !== "in" || !msg.mid || msg.readSent) return;
    if (conv.kind !== "peer") return;
    void this.node.sendRead(conv.key, msg.mid).then((ok) => {
      if (!ok) return;
      msg.readSent = true;
      this.scheduleHistorySave();
    });
  }

  /** Retry read receipts for the active conversation when a peer reconnects. */
  private retryReadReceipts(peerId: string): void {
    if (this.activeKey !== peerId) return;
    const conv = this.convs.get(peerId);
    if (!conv || conv.kind !== "peer") return;
    for (const m of conv.messages) {
      if (m.dir === "in" && m.mid && !m.readSent) this.markRead(conv, m);
    }
  }

  private syncGroups(groups: Group[]): void {
    for (const g of groups) this.ensureGroupConv(g.id, g.name);
    this.refreshContacts();
  }

  // ------------------------------------------------------------- incoming events

  private onIncomingMessage(e: { from: Member; text: string; ts: number; mid: string }): void {
    const conv = this.ensurePeerConv(e.from);
    const msg: UiMessage = {
      id: crypto.randomUUID(),
      mid: e.mid,
      dir: "in",
      label: e.from.code,
      text: e.text,
      ts: e.ts,
    };
    conv.messages.push(msg);
    this.scheduleHistorySave();
    if (this.activeKey === conv.key) {
      this.markRead(conv, msg);
      this.renderChat();
    } else {
      conv.unread++;
      this.refreshContacts();
    }
    this.screen.render();
  }

  private onReadReceipt(e: { mid: string }): void {
    for (const conv of this.convs.values()) {
      const msg = conv.messages.find((m) => m.mid === e.mid && m.dir === "out");
      if (msg) {
        msg.status = "seen";
        this.scheduleHistorySave();
        if (this.activeKey === conv.key) this.renderChat();
        break;
      }
    }
    this.screen.render();
  }

  private onTyping(from: Member, typing: boolean): void {
    const conv = this.ensurePeerConv(from);
    conv.typing = typing ? Date.now() + 3200 : 0;
    this.refreshContacts();
    if (this.activeKey === conv.key) this.renderChat();
    this.screen.render();
  }

  private onGroupTyping(e: any): void {
    const conv = this.ensureGroupConv(e.groupId, e.groupName);
    conv.typing = e.typing ? Date.now() + 3200 : 0;
    conv.typingLabel = e.from?.code;
    this.refreshContacts();
    if (this.activeKey === conv.key) this.renderChat();
    this.screen.render();
  }

  private onGroupMessage(e: any): void {
    const conv = this.ensureGroupConv(e.groupId, e.groupName);
    conv.messages.push({
      id: crypto.randomUUID(),
      dir: "in",
      label: e.from?.code ?? "member",
      text: e.text,
      ts: e.ts,
    });
    this.scheduleHistorySave();
    if (this.activeKey === conv.key) this.renderChat();
    else {
      conv.unread++;
      this.refreshContacts();
    }
    this.screen.render();
  }

  private onJoinRequest(e: any): void {
    const req = e.request;
    this.system(
      `join request: ${req.from.code} wants #${e.group.name} (${e.group.id}) - /requests to review`
    );
    this.updateHeader();
    this.updateFooter();
  }

  private onJoinResponse(e: any): void {
    if (e.approved && e.group) {
      this.syncGroups(this.node.groups());
      this.ensureGroupConv(e.group.id, e.group.name);
      this.activate(e.group.id);
      this.system(`joined #${e.group.name}`);
    } else {
      this.system(`join failed: ${e.reason ?? "denied"}`);
    }
  }

  private onAgentSent(e: any): void {
    const conv = this.activeConv();
    const label = e.local ? "local agent" : `agent -> ${conv?.code ?? "peer"}`;
    const msg: UiMessage = {
      id: crypto.randomUUID(),
      dir: "agent",
      label,
      text: `> ${e.prompt}\n`,
      ts: Date.now(),
    };
    if (conv) conv.messages.push(msg);
    else this.global.push(msg);
    this.agentMsgs.set(e.xid, { msg, convKey: conv?.key ?? null });
    if (conv) this.scheduleHistorySave();
    this.renderChat();
  }

  private onAgentOutput(e: any): void {
    const map = this.agentMsgs.get(e.xid);
    if (!map) return;
    map.msg.text += stripAnsi(String(e.chunk ?? ""));
    if (!map.convKey || this.activeKey === map.convKey) this.renderChat();
  }

  private onAgentDone(e: any): void {
    const map = this.agentMsgs.get(e.xid);
    if (map) {
      map.msg.text += `\n[agent exited ${e.code ?? "?"}]`;
      this.agentMsgs.delete(e.xid);
      this.scheduleHistorySave();
      this.renderChat();
    }
  }

  private onAgentError(e: any): void {
    this.system(`agent request failed: ${e.reason ?? "declined"}`);
  }

  private onFileProgress(e: any, dir: "up" | "down"): void {
    const pct = e.size ? Math.min(100, Math.round((e.received / e.size) * 100)) : 0;
    const now = Date.now();
    if (now - this.lastProgress < 120 && pct < 100) return;
    this.lastProgress = now;
    this.statusText = `${dir === "up" ? "^" : "v"} ${e.name} ${pct}%`;
    this.updateFooter();
    this.screen.render();
  }

  // ------------------------------------------------------------------ input

  private onSubmit(value: string): void {
    const text = value.trim();
    this.input.clearValue();
    this.stopTyping();
    if (text) {
      if (text.startsWith("/")) void this.handleCommand(text);
      else this.sendChat(text);
    }
    this.focusInput();
    this.screen.render();
  }

  private onInputKey(ch: string, key: any): void {
    if (key && (key.name === "enter" || key.name === "return")) return;
    // The message box grabs keys while focused, so handle chat scrolling here
    // as well as in the screen-level bindings.
    if (key && key.name === "pageup") {
      this.scrollChat(-1);
      return;
    }
    if (key && key.name === "pagedown") {
      this.scrollChat(1);
      return;
    }
    if (!this.activeKey) return;
    const conv = this.convs.get(this.activeKey);
    if (!conv) return;

    const now = Date.now();
    if (now - this.lastTypingSent > 1400) {
      this.lastTypingSent = now;
      if (conv.kind === "peer") void this.node.sendTyping(conv.key, true);
      else void this.node.sendGroupTyping(conv.key, true);
    }
    if (this.typingTimer) clearTimeout(this.typingTimer);
    const keyId = conv.key;
    const kind = conv.kind;
    this.typingTimer = setTimeout(() => {
      if (kind === "peer") void this.node.sendTyping(keyId, false);
      else void this.node.sendGroupTyping(keyId, false);
      this.lastTypingSent = 0;
    }, 2400);
  }

  private stopTyping(): void {
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = undefined;
    }
    this.lastTypingSent = 0;
    const conv = this.activeConv();
    if (!conv) return;
    if (conv.kind === "peer") void this.node.sendTyping(conv.key, false);
    else void this.node.sendGroupTyping(conv.key, false);
  }

  private sendChat(text: string): void {
    const conv = this.activeConv();
    if (!conv) {
      this.system("No conversation selected - /chat <code> or press Tab to pick a peer.");
      return;
    }
    const mid = crypto.randomUUID();
    conv.messages.push({
      id: mid,
      mid,
      dir: "out",
      label: "you",
      text,
      ts: Date.now(),
      status: "sent",
    });
    this.scheduleHistorySave();
    this.chatFollow = true;
    this.renderChat();

    if (conv.kind === "peer") {
      this.node
        .sendMessage(conv.key, text, mid)
        .catch((err) => this.system(`send failed: ${(err as Error).message}`, conv.key));
    } else {
      this.node
        .sendGroupMessage(conv.key, text)
        .catch((err) => this.system(`send failed: ${(err as Error).message}`, conv.key));
    }
  }

  // ---------------------------------------------------------------- commands

  private async handleCommand(line: string): Promise<void> {
    const parts = line.slice(1).trim().split(/\s+/);
    const cmd = (parts.shift() || "").toLowerCase();
    const arg = parts.join(" ");

    try {
      switch (cmd) {
        case "help":
          this.system(HELP);
          break;
        case "id":
          this.system(
            `your code: ${this.node.code}\nnode id: ${this.node.identity.id}\ntcp port: ${this.node.tcpPort}\nhome: ${this.node.paths.home}`
          );
          break;
        case "peers":
          this.showPeers();
          break;
        case "discover":
          this.showDiscover();
          break;
        case "server": {
          if (!arg) {
            this.system(
              this.node.relayServer
                ? `server: ${this.node.relayServer} (${this.node.relayOnline ? "online" : "connecting"})`
                : "no server configured - /server <host:port>"
            );
            break;
          }
          this.node.setRelayServer(arg);
          this.system(`connecting to relay ${arg}...`);
          break;
        }
        case "hub": {
          const addr = process.env.DC_HUB_ADDR;
          this.system(
            addr
              ? `your hub: ${addr}\nfriends: DC_SERVER=${addr} dc`
              : "no embedded hub (set DC_HUB_PORT or run: dc hub)"
          );
          break;
        }
        case "chain": {
          if (!this.node.registryKind) {
            this.system(
              "chain registry: off\nset DC_CHAIN_RPC and DC_CHAIN_CONTRACT to enable it"
            );
            break;
          }
          this.system(
            `chain registry: ${this.node.registryKind}\ncode: ${this.node.code}\n/publish [hub] to register, /find <code> to look someone up`
          );
          break;
        }
        case "find": {
          if (!arg) {
            this.system("usage: /find <code>");
            break;
          }
          if (!this.node.registryKind) {
            this.system("chain registry: off (set DC_CHAIN_RPC and DC_CHAIN_CONTRACT)");
            break;
          }
          this.system(`looking up ${arg} on-chain...`);
          const found = await this.node.lookupRegistry(arg);
          if (!found) {
            this.system(`no registry entry / not reachable: ${arg}`);
            break;
          }
          this.ensurePeerConv(this.peerToMember(found));
          this.activate(found.id);
          this.system(`found ${found.code} via relay`, found.id);
          break;
        }
        case "publish": {
          if (!this.node.registryKind) {
            this.system("chain registry: off (set DC_CHAIN_RPC and DC_CHAIN_CONTRACT)");
            break;
          }
          this.system("publishing to the on-chain registry...");
          const entry = await this.node.publishRegistry(arg || undefined);
          this.system(`published ${entry.code} -> ${entry.hub}`);
          break;
        }
        case "chat":
        case "to": {
          if (!arg) {
            this.system("usage: /chat <code>");
            break;
          }
          let peer: KnownPeer | undefined;
          try {
            peer = this.node.resolvePeer(arg);
          } catch {
            // The peer is no longer known but its saved conversation may be.
            const needle = arg.trim().toLowerCase();
            const saved = [...this.convs.values()].find(
              (c) =>
                c.kind === "peer" &&
                (c.code.toLowerCase() === needle ||
                  c.code.toLowerCase().startsWith(needle))
            );
            if (saved) {
              this.activate(saved.key);
              this.system(`opened saved chat with ${saved.code}`, saved.key);
              break;
            }
            this.system(`error: unknown peer "${arg}" - is it online?`);
            break;
          }
          this.ensurePeerConv(this.peerToMember(peer));
          this.activate(peer.id);
          this.system(`talking to ${peer.code}`, peer.id);
          break;
        }
        case "msg": {
          const m = arg.match(/^(\S+)\s+([\s\S]+)$/);
          if (!m) {
            this.system("usage: /msg <code> <text>");
            break;
          }
          const peer = this.node.resolvePeer(m[1]);
          const conv = this.ensurePeerConv(this.peerToMember(peer));
          const mid = crypto.randomUUID();
          conv.messages.push({
            id: mid,
            mid,
            dir: "out",
            label: "you",
            text: m[2],
            ts: Date.now(),
            status: "sent",
          });
          this.activate(peer.id);
          this.scheduleHistorySave();
          await this.node.sendMessage(peer.id, m[2], mid);
          this.renderChat();
          break;
        }
        case "file": {
          if (!arg) {
            this.system("usage: /file <path>");
            break;
          }
          const conv = this.activeConv();
          if (!conv || conv.kind !== "peer") {
            this.system("select a peer (not a group) before sending a file");
            break;
          }
          const abs = this.expandPath(arg);
          this.system(`^ sending ${path.basename(abs)} -> ${conv.code}`, conv.key);
          await this.node.sendFile(conv.key, abs);
          break;
        }
        case "group": {
          if (!arg) {
            this.system("usage: /group <name>");
            break;
          }
          const group = this.node.createGroup(arg);
          this.ensureGroupConv(group.id, group.name);
          this.activate(group.id);
          this.system(`created group #${group.name} - id ${group.id}`, group.id);
          break;
        }
        case "groups": {
          const groups = this.node.groups();
          this.system(
            groups.length
              ? groups
                  .map(
                    (g) =>
                      `#${g.name}  ${g.id}  admin:${g.adminCode}  members:${g.members.length}`
                  )
                  .join("\n")
              : "no groups yet - /group <name>"
          );
          break;
        }
        case "join": {
          if (!arg) {
            this.system("usage: /join <groupId>");
            break;
          }
          this.system(`requesting to join ${arg}...`);
          const res = await this.node.requestJoinGroup(arg);
          if (res.approved && res.group) {
            this.syncGroups(this.node.groups());
            this.ensureGroupConv(res.group.id, res.group.name);
            this.activate(res.group.id);
            this.system(`joined #${res.group.name}`);
          } else {
            this.system(`join failed: ${res.reason ?? "denied"}`);
          }
          break;
        }
        case "leave": {
          if (!arg) {
            this.system("usage: /leave <groupId>");
            break;
          }
          const ok = this.node.leaveGroup(arg);
          this.system(ok ? `left ${arg}` : `not in ${arg}`);
          this.syncGroups(this.node.groups());
          break;
        }
        case "requests":
          this.showPending();
          break;
        case "approve":
          this.decide(Number.parseInt(arg, 10), true);
          break;
        case "deny":
          this.decide(Number.parseInt(arg, 10), false);
          break;
        case "agent": {
          const conv = this.activeConv();
          if (!conv || conv.kind !== "peer") {
            this.system("select a peer before /agent");
            break;
          }
          if (!arg) {
            this.system("usage: /agent <prompt>");
            break;
          }
          await this.node.requestAgent(conv.key, arg);
          break;
        }
        case "localagent": {
          if (!arg) {
            this.system("usage: /localagent <prompt>");
            break;
          }
          void this.node.runLocalAgent(arg);
          break;
        }
        case "name": {
          if (!arg) {
            this.system(`display name: ${this.node.identity.name}`);
            break;
          }
          this.node.identity.name = arg;
          this.system(`display name set to ${arg}`);
          break;
        }
        case "clear": {
          const conv = this.activeConv();
          if (conv) {
            conv.messages = [];
            conv.unread = 0;
            this.scheduleHistorySave();
            this.refreshContacts();
          } else {
            this.global = [];
          }
          this.renderChat();
          break;
        }
        case "quit":
        case "exit":
          void this.quit();
          break;
        default:
          this.system(`unknown command /${cmd} - try /help`);
      }
    } catch (err) {
      this.system(`error: ${(err as Error).message}`);
    }
  }

  private showPeers(): void {
    const peers = this.node.peers();
    this.system(
      peers.length
        ? peers
            .map(
              (p) =>
                `${p.online ? "o" : "."} ${p.code}${p.relay ? "  (relay)" : ""}` +
                (p.groups && p.groups.length
                  ? `  groups: ${p.groups.map((g) => g.id).join(", ")}`
                  : "")
            )
            .join("\n")
        : "no peers discovered yet - make sure another dc is running (LAN or relay)"
    );
  }

  private showDiscover(): void {
    const lines: string[] = [];
    for (const p of this.node.peers()) {
      for (const g of p.groups ?? []) {
        lines.push(`${g.id}  #${g.name}  admin:${g.adminCode}`);
      }
    }
    this.system(
      lines.length ? `discoverable groups:\n${lines.join("\n")}` : "no groups advertised on the LAN"
    );
  }

  private showPending(): void {
    const list = this.node.pendingList();
    if (!list.length) {
      this.system("no pending requests");
      return;
    }
    const lines = list.map((p: PendingItem, i: number) =>
      p.kind === "join"
        ? `[${i}] join: ${p.request.from.code} -> #${p.group.name} (${p.group.id})`
        : `[${i}] agent: ${p.info.from.code} -> "${p.info.prompt.slice(0, 48)}"`
    );
    this.system(`pending requests:\n${lines.join("\n")}\n/approve <n> | /deny <n>`);
  }

  private decide(index: number, approve: boolean): void {
    const item = approve ? this.node.approvePending(index) : this.node.denyPending(index);
    if (!item) {
      this.system(`no pending request at index ${index}`);
      return;
    }
    if (item.kind === "join") {
      this.system(
        `${approve ? "approved" : "denied"} ${item.request.from.code} for #${item.group.name}`
      );
    } else {
      this.system(
        `${approve ? "approved" : "denied"} agent request from ${item.info.from.code}`
      );
    }
    this.refreshContacts();
    this.updateHeader();
    this.updateFooter();
  }

  private expandPath(input: string): string {
    let p = input.trim();
    if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
    if (!path.isAbsolute(p)) p = path.resolve(process.cwd(), p);
    return p;
  }

  // ------------------------------------------------------------------ render

  private chatWidth(): number {
    const W = Number(this.screen.width) || 80;
    const left = this.contacts.hidden ? 0 : Number(this.contacts.width) || 0;
    const w = typeof this.chat.width === "number" ? this.chat.width : W - left;
    return Math.max(20, Math.floor(w) - 4);
  }

  private centerBlock(block: string, width: number): string {
    return block
      .split("\n")
      .map((line) => {
        const pad = Math.max(0, Math.floor((width - visibleLen(line)) / 2));
        return " ".repeat(pad) + line;
      })
      .join("\n");
  }

  private renderChat(): void {
    const width = this.chatWidth();
    if (!this.activeKey) {
      const lines: string[] = [];

      // Pick the widest logo tier that fits this pane; degrade gracefully.
      let tier = this.logoTier;
      if (logoWidth(tier) > width) tier = "small";
      if (logoWidth(tier) <= width) {
        lines.push(this.centerBlock(bannerStaticTags(tier), width));
      } else {
        lines.push(this.centerBlock(`{bold}{#ff9966-fg}D C{/}`, width));
      }
      lines.push("");
      lines.push(`{bold}{#ff9966-fg}Welcome to Discovery-Connect{/}`);

      const online = this.node.peers().filter((p) => p.online).length;
      const groups = this.node.groups().length;
      const pushWrapped = (text: string, color?: string) => {
        for (const l of wrapRaw(text, width)) {
          lines.push(color ? `{${color}-fg}${escapeTags(l)}{/}` : escapeTags(l));
        }
      };
      pushWrapped(`Your code: ${this.node.code}`, "cyan");
      pushWrapped(`Share it with peers on your network.`, "gray");
      const hubAddr = process.env.DC_HUB_ADDR;
      if (hubAddr) pushWrapped(`Your hub: ${hubAddr}`, "gray");
      if (this.node.relayServer) {
        pushWrapped(
          `Server: ${this.node.relayServer} (${this.node.relayOnline ? "online" : "connecting"})`,
          this.node.relayOnline ? "green" : "yellow"
        );
      }
      pushWrapped(`${online} peer(s) online - ${groups} group(s)`, "gray");
      lines.push("");
      pushWrapped(`Press Tab to pick a peer, or type /help`, "gray");

      if (this.global.length) {
        lines.push("");
        for (const m of this.global) {
          for (const l of wrapRaw(`- ${m.text}`, width)) lines.push(`{gray-fg}${escapeTags(l)}{/}`);
        }
      }
      this.chat.setLabel(" Chat ");
      this.chat.setContent(lines.join("\n"));
      if (this.chatFollow) this.chat.setScrollPerc(100);
      return;
    }

    const conv = this.convs.get(this.activeKey);
    if (!conv) return;
    const typingNow = conv.typing > Date.now();
    this.chat.setLabel(
      ` Chat - ${conv.title}${typingNow ? " [typing] " : " "} `
    );

    const out: string[] = [];
    for (const msg of conv.messages) {
      if (msg.dir === "sys") {
        out.push(`{gray-fg}- ${escapeTags(msg.text)}{/}`);
        continue;
      }
      out.push(...this.renderMessageBox(msg, width));
    }
    if (typingNow) {
      out.push(`{magenta-fg}${this.spinner()} ${escapeTags(conv.typingLabel ?? conv.code)} is typing...{/}`);
    }
    if (out.length === 0) {
      out.push(`{gray-fg}No messages yet - say hello!{/}`);
    }
    this.chat.setContent(out.join("\n"));
    if (this.chatFollow) this.chat.setScrollPerc(100);
  }

  private renderMessageBox(m: UiMessage, width: number): string[] {
    const isOut = m.dir === "out";
    const isAgent = m.dir === "agent";
    const border = isAgent
      ? "magenta"
      : isOut
      ? m.status === "seen"
        ? "green"
        : "gray"
      : "cyan";

    const boxW = Math.max(16, Math.min(64, width));
    const inner = Math.max(8, boxW - 4);

    let topText = `${isOut ? "you" : m.label || "peer"} - ${fmtTime(m.ts)}`;
    if (topText.length > boxW - 8) topText = topText.slice(0, boxW - 8);
    const status = isOut ? (m.status === "seen" ? "[seen]" : "[sent]") : "";

    const topDash = Math.max(0, boxW - 5 - topText.length);
    const bottomDash = Math.max(0, boxW - 5 - status.length);

    const colorize = (s: string) => `{${border}-fg}${s}{/}`;
    const lines: string[] = [];
    lines.push(colorize(`+- ${topText} ${"-".repeat(topDash)}+`));
    for (const raw of wrapRaw(m.text, inner)) {
      const padded = (raw + " ".repeat(Math.max(0, inner - raw.length))).slice(0, inner);
      lines.push(`${colorize("|")} ${escapeTags(padded)} ${colorize("|")}`);
    }
    lines.push(
      status
        ? colorize(`+- ${status} ${"-".repeat(bottomDash)}+`)
        : colorize(`+${"-".repeat(boxW - 2)}+`)
    );

    if (isOut) {
      const indent = Math.max(0, width - boxW);
      return lines.map((l) => " ".repeat(indent) + l);
    }
    return lines;
  }

  private updateHeader(): void {
    const W = Number(this.screen.width) || 80;
    const peers = this.node.peers();
    const online = peers.filter((p) => p.online).length;
    const pending = this.node.pendingList().length;
    const clock = new Date().toLocaleTimeString();
    const code = escapeTags(this.node.code);
    const net = this.node.relayServer
      ? this.node.relayOnline
        ? "{green-fg}net{/}"
        : "{yellow-fg}net{/}"
      : process.env.DC_HUB_ADDR
      ? "{cyan-fg}hub{/}"
      : "";
    if (W < 64) {
      this.header.setContent(
        ` {bold}dc{/} {#ff9966-fg}${code}{/}  ${online} online` +
          (net ? `  ${net}` : "") +
          (pending ? `  {yellow-fg}${pending} pending{/}` : "") +
          `  {gray-fg}${clock}{/}`
      );
      return;
    }
    this.header.setContent(
      ` {bold}dc{/} {gray-fg}discovery-connect{/}   {#ff9966-fg}${code}{/}   ` +
        `{green-fg}o{/} ${online} online   ` +
        (net ? `${net}   ` : "") +
        (pending ? `{yellow-fg}${pending} pending{/}   ` : "") +
        `{gray-fg}${clock}{/}`
    );
  }

  private updateFooter(): void {
    const W = Number(this.screen.width) || 80;
    const parts: string[] = [];
    if (this.statusText) parts.push(`{cyan-fg}${escapeTags(this.statusText)}{/}`);
    const pending = this.node.pendingList().length;
    if (pending) parts.push(`{yellow-fg}${pending} pending{/} - /requests`);

    const hints =
      W < 64
        ? "{gray-fg}Tab focus | PgUp/PgDn | Ctrl-C quit{/}"
        : W < 90
        ? "{gray-fg}Tab focus | Enter send | PgUp/PgDn | /help | Ctrl-C quit{/}"
        : "{gray-fg}Tab focus | Enter send | PgUp/PgDn scroll | /help | Ctrl-C quit{/}";
    this.footer.setContent(`${hints}\n${parts.join("   ")}`);
  }

  /** Dedicated typing box above the input. */
  private refreshTypingBar(): void {
    const now = Date.now();
    const names: string[] = [];
    for (const conv of this.convs.values()) {
      if (conv.typing > now) {
        const who = conv.typingLabel ?? conv.code;
        if (!names.includes(who)) names.push(who);
      }
    }
    if (!names.length) {
      this.typingBar.setContent(" {gray-fg}[typing]{/} {gray-fg}-{/}");
      return;
    }
    const W = Number(this.screen.width) || 80;
    const list =
      W < 64 && names.length > 1 ? `${names.length} people` : names.join(", ");
    this.typingBar.setContent(
      ` {magenta-fg}[typing] ${this.spinner()} ${escapeTags(list)} typing...{/}`
    );
  }

  // ------------------------------------------------------------------ contacts

  private refreshContacts(): void {
    const now = Date.now();
    const peers = this.node.peers();
    const groups = this.node.groups();
    const items: string[] = [];
    const entries: Entry[] = [];
    const cw = this.contacts.hidden ? 0 : Number(this.contacts.width) || 30;
    const compact = cw > 0 && cw < 28;

    items.push("{bold}{#ff9966-fg}PEERS{/}");
    entries.push({ kind: "header" });
    if (peers.length === 0) {
      const where = this.node.relayServer
        ? this.node.relayOnline
          ? "waiting for relay peers..."
          : "connecting to relay..."
        : "scanning LAN...";
      items.push(`{gray-fg}  ${this.spinner()} ${where}{/}`);
      entries.push({ kind: "header" });
    }
    for (const peer of peers) {
      const conv = this.convs.get(peer.id);
      const typing = conv && conv.typing > now;
      const active = this.activeKey === peer.id;
      const dot = peer.online ? "{green-fg}o{/}" : "{gray-fg}.{/}";
      const mark = active ? "{cyan-fg}>{/}" : " ";
      const typ = typing
        ? compact
          ? ` {magenta-fg}${this.spinner()}{/}`
          : ` {magenta-fg}${this.spinner()} typing{/}`
        : "";
      const unread = conv && conv.unread > 0 ? ` {yellow-fg}(${conv.unread}){/}` : "";
      items.push(`${mark} ${dot} ${escapeTags(peer.code)}${typ}${unread}`);
      entries.push({ kind: "peer", id: peer.id });
    }

    items.push("{bold}{#ff9966-fg}GROUPS{/}");
    entries.push({ kind: "header" });
    if (groups.length === 0) {
      items.push("{gray-fg}  /group <name>{/}");
      entries.push({ kind: "header" });
    }
    for (const g of groups) {
      const conv = this.convs.get(g.id);
      const typing = conv && conv.typing > now;
      const active = this.activeKey === g.id;
      const mark = active ? "{cyan-fg}>{/}" : " ";
      const typ = typing
        ? compact
          ? ` {magenta-fg}${this.spinner()}{/}`
          : ` {magenta-fg}${this.spinner()} typing{/}`
        : "";
      const unread = conv && conv.unread > 0 ? ` {yellow-fg}(${conv.unread}){/}` : "";
      items.push(
        `${mark} {magenta-fg}#${escapeTags(g.name)}{/}${compact ? "" : ` {gray-fg}${g.id}{/}`}${typ}${unread}`
      );
      entries.push({ kind: "group", id: g.id });
    }

    // Conversations restored from ~/.dc/history.json whose peer is no longer
    // known and whose group is no longer joined. Keep them reachable so old
    // chats are readable after a restart.
    const known = new Set<string>([
      ...peers.map((p) => p.id),
      ...groups.map((g) => g.id),
    ]);
    const archived = [...this.convs.values()]
      .filter((c) => !known.has(c.key) && c.messages.some((m) => m.dir !== "sys"))
      .sort((a, b) => lastMessageTs(b) - lastMessageTs(a));

    if (archived.length) {
      items.push("{bold}{#ff9966-fg}HISTORY{/}");
      entries.push({ kind: "header" });
      for (const conv of archived) {
        const active = this.activeKey === conv.key;
        const mark = active ? "{cyan-fg}>{/}" : " ";
        const icon =
          conv.kind === "group"
            ? `{magenta-fg}${escapeTags(conv.title)}{/}`
            : `{gray-fg}o{/} ${escapeTags(conv.code || conv.title)}`;
        const unread = conv.unread > 0 ? ` {yellow-fg}(${conv.unread}){/}` : "";
        items.push(`${mark} ${icon} {gray-fg}saved{/}${unread}`);
        entries.push({ kind: conv.kind, id: conv.key });
      }
    }

    const idx = typeof this.contacts.selected === "number" ? this.contacts.selected : 0;
    this.entries = entries;
    this.contacts.setItems(items);
    if (Number.isInteger(idx) && idx >= 0 && idx < items.length) this.contacts.select(idx);
  }

  private onSelect(index: number): void {
    const entry = this.entries[index];
    if (!entry || entry.kind === "header" || !entry.id) return;

    if (entry.kind === "peer") {
      const peer = this.node.peers().find((p) => p.id === entry.id);
      if (peer) this.ensurePeerConv(this.peerToMember(peer));
      this.activate(entry.id);
    } else {
      const group = this.node.getGroup(entry.id);
      if (group) this.ensureGroupConv(group.id, group.name);
      this.activate(entry.id);
    }
    this.focusInput();
  }

  // ------------------------------------------------------------------- misc

  private system(text: string, key?: string): void {
    const msg: UiMessage = {
      id: crypto.randomUUID(),
      dir: "sys",
      label: "",
      text,
      ts: Date.now(),
    };
    const targetKey = key ?? this.activeKey;
    if (targetKey) {
      const conv = this.convs.get(targetKey);
      if (conv) conv.messages.push(msg);
      else this.global.push(msg);
    } else {
      this.global.push(msg);
    }
    this.renderChat();
    this.screen.render();
  }

  async quit(): Promise<void> {
    if (this.quitting) return;
    this.quitting = true;
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    if (this.splashTimer) clearInterval(this.splashTimer);
    if (this.typingTimer) clearTimeout(this.typingTimer);
    this.history.flush();
    try {
      await this.node.stop();
    } catch {
      /* ignore */
    }
    this.screen.destroy();
    process.exit(0);
  }
}
