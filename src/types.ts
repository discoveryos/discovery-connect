/**
 * Core types shared across Discovery-Connect (dc).
 *
 * DCTP = Discovery Connect Protocol.
 *   - Discovery runs over UDP multicast on the LAN (no internet required).
 *   - Sessions run over TCP using length-prefixed JSON frames with an
 *     optional binary payload (used by DCFTP file chunks).
 */

export interface Identity {
  /** Stable UUID for this node. */
  id: string;
  /** Human-friendly address, e.g. "86-13-kali". */
  code: string;
  /** Display name shown to peers. */
  name: string;
  createdAt: number;
}

export interface GroupSummary {
  id: string;
  name: string;
  adminId: string;
  adminCode: string;
}

export interface Member {
  id: string;
  code: string;
  name: string;
}

export interface Group {
  id: string;
  name: string;
  adminId: string;
  adminCode: string;
  members: Member[];
  createdAt: number;
}

export interface Presence {
  magic: "DCTP";
  v: number;
  id: string;
  code: string;
  name: string;
  tcpPort: number;
  groups: GroupSummary[];
  ts: number;
}

export interface KnownPeer {
  id: string;
  code: string;
  name: string;
  host: string;
  port: number;
  groups?: GroupSummary[];
  lastSeen: number;
  /** true while this peer is currently reachable. */
  online?: boolean;
  /** true when this peer is reached through a relay hub, not directly. */
  relay?: boolean;
}

/** A single decoded DCTP frame. */
export interface DcFrame {
  header: FrameHeader;
  binary?: Buffer;
}

export type FrameType =
  | "hello"
  | "peer_list"
  | "message"
  | "ack"
  | "file_offer"
  | "file_accept"
  | "file_reject"
  | "file_chunk"
  | "file_done"
  | "file_error"
  | "typing"
  | "read"
  | "group_join_request"
  | "group_join_response"
  | "group_state"
  | "group_message"
  | "group_typing"
  | "group_leave"
  | "agent_request"
  | "agent_response"
  | "agent_output"
  | "agent_done"
  | "ping"
  | "pong";

export interface FrameHeader {
  t: FrameType;
  /** Number of binary bytes that follow the JSON header. */
  binLen?: number;
  [key: string]: unknown;
}

export type LogLevel = "info" | "warn" | "error" | "debug";

export interface GroupJoinRequest {
  /** Request id used to match the response. */
  rid: string;
  groupId: string;
  groupName: string;
  from: Member;
  ts: number;
}

export interface FileOfferInfo {
  xid: string;
  name: string;
  size: number;
  sha256?: string;
  from: Member;
}

export interface AgentRequestInfo {
  xid: string;
  prompt: string;
  from: Member;
}
