import { Logger } from "../config";
import { keccak256Hex } from "./keccak";

/**
 * A tiny on-chain peer registry ("phone book") for Discovery-Connect.
 *
 * The contract stores, per code, the relay hub that code is reachable through
 * plus a display name. Messages and files still travel over DCTP/relay; the
 * chain is only used to discover *where* a code lives. Everything is optional:
 * without `DC_CHAIN_RPC`/`DC_CHAIN_CONTRACT` the node behaves exactly as before.
 */

export interface RegistryEntry {
  code: string;
  name?: string;
  /** Relay hub address, "host:port". */
  hub: string;
  /** Unix ms when the entry was last updated (from the chain timestamp). */
  updatedAt?: number;
  /** Address that registered the entry, when the chain reports it. */
  owner?: string;
}

export interface PeerRegistry {
  readonly kind: string;
  lookup(code: string): Promise<RegistryEntry | undefined>;
  publish(entry: RegistryEntry): Promise<{ tx?: string }>;
}

/** Normalize "host" or "host:port" to "host:port", or return undefined. */
export function normalizeHub(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const s = input.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!s) return undefined;
  const m = /^([A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\])(?::(\d{1,5}))?$/.exec(s);
  if (!m) return undefined;
  const port = m[2] ? Number(m[2]) : 42070;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return `${m[1]}:${port}`;
}

// ---------------------------------------------------------------- ABI helpers

const WORD = 64;

function strip0x(hex: string): string {
  return hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
}

function word(value: bigint | number): string {
  return BigInt(value).toString(16).padStart(WORD, "0");
}

function encodeDynamicString(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  const hex = bytes.toString("hex");
  const padded = hex + "0".repeat((WORD - (hex.length % WORD)) % WORD);
  return word(bytes.length) + padded;
}

/** ABI-encode a tuple of dynamic strings (head offsets + tails). */
function encodeStringTuple(values: string[]): string {
  const head: string[] = [];
  const tails: string[] = [];
  let offset = 32 * values.length;
  for (const value of values) {
    const tail = encodeDynamicString(value);
    head.push(word(offset));
    tails.push(tail);
    offset += tail.length / 2;
  }
  return head.join("") + tails.join("");
}

/** Four-byte function selector as bare hex (no `0x`), e.g. "461a4478". */
export function selector(signature: string): string {
  return keccak256Hex(signature).slice(2, 10);
}

export const SELECTOR_RESOLVE = selector("resolve(string)");
export const SELECTOR_REGISTER = selector("register(string,string,string)");

export function encodeResolveCall(code: string): string {
  return SELECTOR_RESOLVE + encodeStringTuple([code]);
}

export function encodeRegisterCall(code: string, hub: string, name: string): string {
  return SELECTOR_REGISTER + encodeStringTuple([code, hub, name]);
}

function readWord(hex: string, index: number): bigint {
  const start = index * WORD;
  return BigInt("0x" + (hex.slice(start, start + WORD) || "0"));
}

function readStringAt(hex: string, byteOffset: number): string {
  const start = byteOffset * 2;
  const length = Number(readWord(hex, byteOffset / 32));
  const data = hex.slice(start + WORD, start + WORD + length * 2);
  return Buffer.from(data, "hex").toString("utf8");
}

/** ABI-encode the `resolve` return tuple (handy for mocks and contract tests). */
export function encodeResolveResult(entry: RegistryEntry): string {
  const hub = encodeDynamicString(entry.hub);
  const name = encodeDynamicString(entry.name ?? "");
  const updatedAt = entry.updatedAt ? Math.floor(entry.updatedAt / 1000) : 0;
  const owner = strip0x(entry.owner ?? "0x" + "0".repeat(40)).padStart(WORD, "0");
  const head =
    word(4 * 32) +
    word(4 * 32 + hub.length / 2) +
    word(updatedAt) +
    owner.slice(-WORD);
  return "0x" + head + hub + name;
}

/**
 * Decode the return tuple `(string hub, string name, uint64 updatedAt,
 * address owner)`. Returns undefined for an empty/unregistered entry.
 */
export function decodeResolveResult(result: string): RegistryEntry | undefined {
  const hex = strip0x(result || "");
  if (hex.length < 4 * WORD) return undefined;
  const hubOffset = Number(readWord(hex, 0));
  const nameOffset = Number(readWord(hex, 1));
  const updatedAt = Number(readWord(hex, 2));
  const owner = "0x" + hex.slice(3 * WORD + 24, 4 * WORD);
  const hub = readStringAt(hex, hubOffset);
  if (!hub) return undefined;
  const name = nameOffset ? readStringAt(hex, nameOffset) : "";
  return {
    code: "",
    hub,
    name: name || undefined,
    updatedAt: updatedAt ? updatedAt * 1000 : undefined,
    owner: /^0x0{40}$/.test(owner) ? undefined : owner,
  };
}

// ------------------------------------------------------------------ JSON-RPC

async function rpc(url: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
  });
  if (!res.ok) throw new Error(`rpc HTTP ${res.status} from ${url}`);
  const json = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (json.error) throw new Error(json.error.message ?? "rpc error");
  return json.result;
}

// -------------------------------------------------------------------- EVM

export interface EvmRegistryOptions {
  rpc: string;
  contract: string;
  /** Unlocked account for `eth_sendTransaction` (e.g. a dev node). */
  from?: string;
  logger?: Logger;
}

/**
 * Read/write registry backed by an EVM-compatible chain over JSON-RPC.
 *
 * Reads use `eth_call`, so a normal public RPC endpoint is enough. Writes use
 * `eth_sendTransaction`, which requires an unlocked account on the node (works
 * with Anvil/Hardhat or a dedicated signer). We do not implement local key
 * signing to keep the package dependency-free.
 */
export class EvmRegistry implements PeerRegistry {
  readonly kind = "evm";

  constructor(private opts: EvmRegistryOptions) {}

  async lookup(code: string): Promise<RegistryEntry | undefined> {
    const data = "0x" + encodeResolveCall(code);
    const result = await rpc(this.opts.rpc, "eth_call", [
      { to: this.opts.contract, data },
      "latest",
    ]);
    const entry = decodeResolveResult(String(result ?? ""));
    if (!entry) return undefined;
    entry.code = code;
    entry.hub = normalizeHub(entry.hub) ?? entry.hub;
    return entry;
  }

  async publish(entry: RegistryEntry): Promise<{ tx?: string }> {
    const hub = normalizeHub(entry.hub);
    if (!hub) throw new Error(`invalid hub address: ${entry.hub}`);
    let from = this.opts.from;
    if (!from) {
      const accounts = await rpc(this.opts.rpc, "eth_accounts", []);
      if (Array.isArray(accounts) && accounts.length) from = String(accounts[0]);
    }
    if (!from) {
      throw new Error("no unlocked account; set DC_CHAIN_FROM to an account the node controls");
    }
    const data = "0x" + encodeRegisterCall(entry.code, hub, entry.name ?? "");
    const tx = await rpc(this.opts.rpc, "eth_sendTransaction", [
      { from, to: this.opts.contract, data },
    ]);
    return { tx: typeof tx === "string" ? tx : undefined };
  }
}

/** Build a registry from env, or return undefined if chain mode is off. */
export function createRegistryFromEnv(logger?: Logger): PeerRegistry | undefined {
  const rpcUrl = process.env.DC_CHAIN_RPC?.trim();
  const contract = process.env.DC_CHAIN_CONTRACT?.trim();
  if (!rpcUrl || !contract) return undefined;
  if (!/^0x[0-9a-fA-F]{40}$/.test(contract)) {
    logger?.warn("DC_CHAIN_CONTRACT is not a valid address; chain registry disabled");
    return undefined;
  }
  return new EvmRegistry({
    rpc: rpcUrl,
    contract,
    from: process.env.DC_CHAIN_FROM?.trim() || undefined,
    logger,
  });
}
