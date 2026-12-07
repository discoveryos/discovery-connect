# dc — Discovery-Connect

```
 ██████╗   ██████╗
 ██╔══██╗ ██╔════╝
 ██║  ██║ ██║
 ██║  ██║ ██║
 ██████╔╝ ╚██████╗
 ╚═════╝   ╚═════╝
```

**Discovery-Connect (`dc`)** is a terminal messenger with its own wire protocol,
**DCTP (Discovery Connect Protocol)**. Nodes find each other over UDP multicast
when they share a LAN, and can also meet through a small self-hosted **relay
hub** so friends on different networks show up as online. Core chat, files, and
groups need no internet at all.

Logo generated with `oh-my-logo` — palette **sunset**, `--filled`. The default
UI is pure ASCII so it renders correctly in `POSIX`/non-UTF-8 terminals (set
`DC_UNICODE=1` for the block-art variant).

---

## Install

The quickest way to get `dc` is the curl installer:

```bash
curl -fsSL https://raw.githubusercontent.com/discoveryos/discovery-connect/main/install.sh | bash
```

It installs into `~/.local/share/discovery-connect`, puts the `dc` command in
`~/.local/bin`, and keeps your identity/chats in `~/.dc` (never touched on
upgrade or uninstall). No sudo is required. If Node.js >= 18 is missing, a
portable Node LTS is downloaded into the install directory.

On **Termux (Android)**, official Node builds are glibc-linked and cannot run,
so the installer uses Termux's own Node (`pkg install nodejs`) and links `dc`
into `$PREFIX/bin`. If your Termux Node is already broken (for example a
missing `libicu`), repair it first:

```bash
pkg update && pkg upgrade -y && pkg install --reinstall nodejs
```

```bash
# inspect the script first if you prefer
curl -fsSL https://raw.githubusercontent.com/discoveryos/discovery-connect/main/install.sh -o install.sh
less install.sh && bash install.sh

# custom locations / ref
bash install.sh --dir ~/opt/dc --bin ~/.local/bin --version main

# remove (keeps ~/.dc); add --purge to delete the install directory too
bash install.sh --uninstall
```

If `~/.local/bin` is not on your `PATH`, the installer prints the one line to
add. To manage Node yourself, set `DC_NO_NODE_INSTALL=1`.

---

## Features

- 🆔 **Generated code per user** — first run creates a stable human address like
  `86-13-kali` plus a UUID node id, stored in `~/.dc/identity.json`.
- 📡 **Two ways to meet** — zero-config UDP multicast discovery on a LAN, or a
  self-hosted relay hub (`dc hub`) for friends on other networks. No account.
- 💬 **1:1 chat** with a dedicated **typing box** (animated spinner +
  `typing...`) and **read receipts** — a sent message box turns **green**
  (`[seen]`) when the other side has actually viewed it.
- 💾 **Persistent chat history** — conversations are saved to
  `~/.dc/history.json` and restored after you quit and reopen `dc`, even when
  the other peer is offline. Old chats without a live peer appear under a
  `HISTORY` section in the left pane.
- 📦 **DCFTP** — magic-wormhole-style file transfer with streaming
  backpressure, `<file>.dctp-part` temp files, and **SHA-256 verification**.
- 👥 **Groups / communities** — admin-hosted, **join requests** go to the admin
  and only approved members are added; group chat and group typing are relayed.
- 🤖 **Coding-agent bridge** — ask a peer to run `opencode` (or any CLI agent),
  or run it locally. Remote requests require explicit approval.
- 🖥️ **Responsive TUI** — panes for peers/groups, chat, a dedicated typing box,
  input, and status; animated sunset logo splash; ASCII-safe by default.
- 🧪 **Tested end-to-end** — discovery, chat, typing, read receipts, files,
  groups, agent bridge, relay-hub presence/messaging, and on-chain discovery.

---

## Quick start

```bash
cd discovery-connect
npm install
npm run build

# start the TUI
node dist/src/index.js

# or install the `dc` command globally
npm link
dc
```

On first run `dc` prints/uses your generated code:

```
code:     86-13-kali
node id:  5b0f... 
home:     ~/.dc
```

Share that code with peers. On a LAN they appear automatically in the left pane.

### Meeting friends on another network

`dc` starts a relay hub on this machine automatically (port `42070`) and joins
it, so you are in the roster. A friend only needs to point at it:

```bash
# you: just run dc. It prints/uses your hub address, e.g. 203.0.113.5:42070
dc

# friend: join that hub
dc --server 203.0.113.5:42070
# or: DC_SERVER=203.0.113.5:42070 dc
```

You both appear online and can chat, send files, and use groups through the hub.
On a VPS, run the hub headless and forward/open the port:

```bash
dc hub --port 42070          # prints the DC_SERVER=... line to share
```

The relay is a plain TCP rendezvous/forwarder — think of it as your own small
server. Every client opens one TCP session to the hub; the hub broadcasts the
roster and forwards addressed frames. An optional on-chain **phone book** can
tell clients which hub to join, but messages never go on-chain (see below).

### Finding friends with an on-chain registry (optional)

The chain is used only for **discovery**, never for chat or files. A tiny
contract maps your code to the relay hub you are reachable through:

```
code "86-13-kali"  ->  hub "203.0.113.5:42070", name "kali"
```

Point `dc` at any EVM-compatible chain and the deployed
[`contracts/DcRegistry.sol`](./contracts/DcRegistry.sol):

```bash
export DC_CHAIN_RPC=https://rpc.example.org     # read-only RPC is enough
export DC_CHAIN_CONTRACT=0x...                  # deployed DcRegistry address
export DC_CHAIN_FROM=0x...                      # optional: unlocked account for writes
```

Then register your own code and look friends up:

```bash
dc register 203.0.113.5:42070   # publish your code -> hub
dc find 86-13-kali              # look a friend up
dc chain                        # show registry status for your own code
```

`dc msg` / `dc send` also fall back to the registry automatically: if a code is
not in the LAN/relay roster, `dc` looks it up on-chain, joins the advertised
hub, and delivers the message. In the TUI use `/find <code>` and
`/publish [hub]`.

Notes:

- Writes use `eth_sendTransaction`, so the RPC node must control an unlocked
  account (`DC_CHAIN_FROM`, otherwise the first `eth_accounts` entry). Local key
  signing is intentionally out of scope to keep the package dependency-free.
- Anyone can register any code unless you add access control to the contract;
  treat the registry as a hint, not an identity proof.
- Without `DC_CHAIN_RPC` + `DC_CHAIN_CONTRACT` everything works exactly as
  before (LAN + self-hosted hub).

---

## Usage

```bash
dc                        # TUI (auto-starts a relay hub)
dc hub [--port 42070]     # standalone relay hub
dc --server <host:port>   # join someone else's hub (or DC_SERVER=...)
dc --no-hub               # do not start an embedded hub (LAN-only)
dc id                     # show your generated code / node id
dc peers                  # list peers (LAN and relay, ~3s)
dc serve                  # headless node, JSON events on stdout
dc msg 86-13-kali "hey"   # one-shot message
dc send 86-13-kali ./a.zip
dc group study-room       # create a group you administer
dc join K7Q2MX            # request to join a group
dc chain                  # show on-chain registry status
dc find 86-13-kali        # look a code up on-chain
dc register <host:port>   # publish your code -> hub on-chain
dc banner --loop          # animate the sunset logo
```

### TUI keys

| Key | Action |
| --- | --- |
| `Tab` | switch focus between the peer list and the input |
| `↑/↓` or `j/k` | move in the peer/group list |
| `PgUp` / `PgDn` | scroll older/newer messages in the chat pane (mouse wheel also works) |
| `Enter` | open the selected conversation / send |
| `Esc` | focus the peer list |
| `/help` | show all commands |
| `Ctrl-C` | quit |

### Important commands

```
/chat <code>          open a conversation
/file <path>          send a file to the active peer (DCFTP)
/group <name>         create an admin-hosted group
/join <groupId>       request to join
/requests             list pending join/agent requests
/approve <n>          approve request n
/deny <n>             deny request n
/agent <prompt>       ask the active peer to run a coding agent
/localagent <prompt>  run opencode locally
/server <host:port>   join a relay hub
/chain                show the on-chain registry status
/find <code>          find a peer via the on-chain registry
/publish [hub]        publish your code -> hub on-chain
/hub                  show this machine's hub address to share
/id                   show your generated code
/clear                clear the active chat and its saved history
```

### Chat history

Messages are written to `~/.dc/history.json` (debounced while you type and
flushed on quit). Only real chat/agent messages are stored — status lines are
not. The newest 1000 messages per conversation are kept.

When you start `dc` again:

- peers you have seen before still show up (offline) in `PEERS`;
- conversations whose peer or group is no longer present appear under
  `HISTORY` as `saved`, and can be opened with `Enter` or `/chat <code>`;
- `/clear` removes the active conversation from both the screen and the file.

Delete `~/.dc/history.json` to wipe all saved chats.

### Group flow

1. Admin: `/group study-room` → prints a short id like `K7Q2MX`.
2. Member: `/join K7Q2MX`.
3. Admin gets a pending request; `/requests` then `/approve 0`.
4. Approved members can chat and send group typing indicators. The admin's
   node relays group traffic (star topology, so the admin should be online).

### Coding-agent flow

A peer sends `/agent <prompt>` to you. If `DC_ALLOW_AGENT=1` is set, the
request is queued (never auto-run) and shown via `/requests`; `/approve 0`
runs the agent and streams its output back. Configure the command with
`DC_AGENT_CMD` (defaults to `opencode run`). Use `/localagent` to run it on
your own machine.

---

## DCTP protocol (v1)

Discovery (UDP multicast `239.255.42.69:42069`, broadcast fallback):

```json
{ "magic": "DCTP", "v": 1, "id": "<uuid>", "code": "86-13-kali",
  "name": "kali", "tcpPort": 38413, "groups": [{ "id": "K7Q2MX", "name": "study-room", "adminId": "...", "adminCode": "86-13-kali" }], "ts": 0 }
```

Sessions (TCP) use length-prefixed frames:

```
+----------------+--------------------------+-------------------+
| uint32 BE      | JSON header (UTF-8)      | binary payload    |
| header length  | { t, binLen, ... }       | binLen bytes      |
+----------------+--------------------------+-------------------+
```

Frame types: `hello`, `peer_list`, `message`, `typing`, `read`, `file_offer`,
`file_chunk`, `file_done`, `file_accept`, `file_error`, `group_join_request`,
`group_join_response`, `group_state`, `group_message`, `group_typing`,
`group_leave`, `agent_request`, `agent_response`, `agent_output`,
`agent_done`, `ping`, `pong`.

Relay mode uses the same frames: a client sends `hello` to the hub, receives
`peer_list` (the full roster), and tags outbound frames with `to: <peer id>`.
The hub adds `from` and forwards the frame; frames without `to` are broadcast.

Read receipts: the receiver sends `{ "t": "read", "mid": "<message id>" }`
when a message is actually displayed; the sender turns that message box green.

---

## Configuration

| Env | Meaning |
| --- | --- |
| `DC_HOME` | config dir (default `~/.dc`) |
| `DC_TCP_PORT` | fixed TCP port (default ephemeral) |
| `DC_SERVER` | relay hub address, e.g. `203.0.113.5:42070` |
| `DC_HUB=0` | do not start an embedded hub |
| `DC_HUB_PORT` | embedded hub port (default `42070`) |
| `DC_DISCOVERY_PORT` | UDP discovery port (default `42069`) |
| `DC_DISCOVERY=0` | disable LAN discovery |
| `DC_UNICODE=1` | use block-art logo instead of ASCII |
| `DC_ALLOW_AGENT=1` | allow peers to request local agent runs (approval still required) |
| `DC_AGENT_CMD` | agent command, e.g. `opencode run` (default) |
| `DC_CHAIN_RPC` | EVM JSON-RPC endpoint (enables the on-chain registry) |
| `DC_CHAIN_CONTRACT` | `DcRegistry` contract address |
| `DC_CHAIN_FROM` | unlocked account for registry writes (optional) |
| `DC_CHAIN_HUB` | default hub used by `dc register` / `/publish` |
| `DC_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` |
| `DC_LOG_TO_FILE=1` | write logs to `~/.dc/logs/dc.log` instead of stderr |

---

## Tests

```bash
npm run test:e2e
```

Boots independent nodes in one process and verifies LAN discovery, chat,
typing, read receipts, DCFTP checksum, group join/approval/relay, the agent
bridge, relay-hub presence + messaging, on-chain registry discovery, and
persistent chat history (21 checks).

---

## Security notes

- `dc` is designed for **trusted networks** (a LAN or your own hub). Traffic is
  not encrypted yet; a relay hub can see peer metadata and message envelopes.
- File transfers auto-accept into `~/.dc/inbox`. Incoming names are sanitized
  and temporary files are integrity-checked before being renamed into place.
- Remote agent execution is **off by default** and always requires approval.
- When exposing a hub on the internet, put it behind TLS/SSH tunnelling or a
  firewall you control; the hub itself has no authentication.
- The optional on-chain registry is **public**: publishing reveals your code,
  display name, and hub address to anyone reading the chain. Lookups leak which
  codes you query to your RPC provider.

---

## Credits

- **Magic Wormhole** — inspiration for the code-based rendezvous and the
  wormhole-style file transfer model (DCFTP). https://github.com/magic-wormhole/magic-wormhole
- **oh-my-logo** — the `DC` logo (`sunset` palette, `--filled`).
- **blessed** — terminal UI widgets.

See [CREDITS.md](./CREDITS.md) for details.
