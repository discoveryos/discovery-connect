import { DcFrame, FrameHeader } from "../types";

/**
 * DCTP wire format (v1):
 *
 *   +----------------+--------------------------+-------------------+
 *   | uint32 BE      | JSON header (UTF-8)      | binary payload    |
 *   | header length  | { t, binLen, ... }       | binLen bytes      |
 *   +----------------+--------------------------+-------------------+
 *
 * All integers are big-endian. `header.binLen` tells the parser how many
 * raw bytes follow the JSON header (0 for control frames).
 */

export const DCTP_VERSION = 1;
export const DCTP_MAGIC = "DCTP";
export const FRAME_HEADER_MAX = 8 * 1024 * 1024; // 8 MiB safety cap

export function encodeFrame(header: FrameHeader, binary?: Buffer): Buffer {
  const bin = binary ?? Buffer.alloc(0);
  const fullHeader: FrameHeader = { ...header, binLen: bin.length };
  const json = Buffer.from(JSON.stringify(fullHeader), "utf8");
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(json.length, 0);
  return Buffer.concat([len, json, bin]);
}

export class FrameParser {
  private buf: Buffer = Buffer.alloc(0);
  private errored = false;

  push(chunk: Buffer): DcFrame[] {
    if (this.errored) return [];
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: DcFrame[] = [];

    while (this.buf.length >= 4) {
      const headerLen = this.buf.readUInt32BE(0);
      if (headerLen <= 0 || headerLen > FRAME_HEADER_MAX) {
        this.errored = true;
        throw new Error(`invalid DCTP header length: ${headerLen}`);
      }
      if (this.buf.length < 4 + headerLen) break;

      const headerText = this.buf.subarray(4, 4 + headerLen).toString("utf8");
      let header: FrameHeader;
      try {
        header = JSON.parse(headerText) as FrameHeader;
      } catch {
        this.errored = true;
        throw new Error("malformed DCTP JSON header");
      }

      const binLen = Number(header.binLen ?? 0);
      if (!Number.isInteger(binLen) || binLen < 0) {
        this.errored = true;
        throw new Error("invalid DCTP binLen");
      }
      if (this.buf.length < 4 + headerLen + binLen) break;

      const start = 4 + headerLen;
      const binary = binLen > 0 ? this.buf.subarray(start, start + binLen) : undefined;
      frames.push({ header, binary });
      this.buf = this.buf.subarray(start + binLen);
    }

    return frames;
  }
}
