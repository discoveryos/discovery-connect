// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * DcRegistry — a tiny peer "phone book" for Discovery-Connect (dc).
 *
 * It maps a human code (e.g. "86-13-kali") to the relay hub that code can be
 * reached through. Messages and files never touch the chain; dc only reads this
 * contract to discover which hub to join.
 *
 * Deploy on any EVM chain (a testnet is fine), then point dc at it:
 *
 *   DC_CHAIN_RPC=https://...
 *   DC_CHAIN_CONTRACT=0x...
 *   DC_CHAIN_FROM=0x...        # optional; an unlocked account for writes
 *
 * Register a code with:
 *   dc register 203.0.113.5:42070
 */
contract DcRegistry {
    struct Entry {
        string hub;
        string name;
        uint64 updatedAt;
        address owner;
    }

    mapping(bytes32 => Entry) private entries;

    event Registered(
        bytes32 indexed key,
        string code,
        string hub,
        string name,
        address owner
    );

    /// Deterministic key for a dc code.
    function keyOf(string memory code) public pure returns (bytes32) {
        return keccak256(bytes(code));
    }

    /// Publish or update the hub for `code`.
    function register(
        string calldata code,
        string calldata hub,
        string calldata name
    ) external {
        bytes32 key = keyOf(code);
        entries[key] = Entry(hub, name, uint64(block.timestamp), msg.sender);
        emit Registered(key, code, hub, name, msg.sender);
    }

    /// Look up the hub for `code`. Empty strings mean "not registered".
    function resolve(
        string calldata code
    )
        external
        view
        returns (
            string memory hub,
            string memory name,
            uint64 updatedAt,
            address owner
        )
    {
        Entry storage e = entries[keyOf(code)];
        return (e.hub, e.name, e.updatedAt, e.owner);
    }
}
