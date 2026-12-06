# Credits & sources

Discovery-Connect (`dc`) is an original implementation, but it stands on the
shoulders of these projects and ideas.

## Magic Wormhole (source / inspiration)

- Project: **Magic Wormhole**
- Source: https://github.com/magic-wormhole/magic-wormhole
- License: MIT
- What we drew from it:
  - The “wormhole” idea of transferring files between machines using a short,
    human-friendly code instead of accounts or a central server.
  - The overall DCFTP flow: offer → stream chunks → verify → finalize.
  - The emphasis on a single integrity-checked final artifact.

`dc` does **not** vendor Magic Wormhole code. Its LAN discovery (UDP
multicast), self-hosted relay hub, and wire framing (DCTP, length-prefixed JSON
+ binary) are independent implementations. DCFTP is a simplified take on the
same user experience.

The relay hub is intentionally ordinary: one TCP rendezvous/forwarder that
broadcasts a peer roster. It is not a blockchain or a distributed ledger, which
keeps it easy to self-host on any VPS with a reachable port.

## Ethereum / EVM (optional registry)

The optional on-chain peer registry uses the public EVM JSON-RPC interface and
the Keccak-256 hash function, both specified by the Ethereum project:

- **Ethereum JSON-RPC** — `eth_call`, `eth_accounts`, `eth_sendTransaction`.
  https://ethereum.org/en/developers/docs/apis/json-rpc/
- **Keccak-256** — used for ABI function selectors and mapping keys. Node's
  built-in SHA3-256 uses different padding, so `src/net/keccak.ts` is a small
  independent implementation of the original Keccak permutation.
  https://keccak.team/keccak.html
- **Solidity ABI** — `src/net/chain.ts` hand-encodes/decodes the
  `register(string,string,string)` and `resolve(string)` calls; no `ethers` or
  `web3` dependency is used.
  https://docs.soliditylang.org/en/latest/abi-spec.html

`contracts/DcRegistry.sol` is an original contract written for this project.
Messages and files never touch the chain; it only maps a code to a relay hub.

## oh-my-logo (logo)

The `dc` logo glyphs were generated with:

```bash
npx oh-my-logo "DC" sunset --filled --no-color
```

- Palette: `sunset` (`#ff9966 → #ff5e62 → #ffa34e`)
- Mode: `--filled`, default `block` font
- The exact generated art is embedded in `src/banner.ts` (`LOGO_ART`), with an
  animated sunset gradient added on top.

## Other

- **blessed** — terminal UI. https://github.com/chjj/blessed
- **Node.js** — runtime, `net`, `dgram`, `crypto`, `fs`, `child_process`.

## License

MIT — see [LICENSE](./LICENSE).
