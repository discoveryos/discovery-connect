import crypto from "node:crypto";
import os from "node:os";
import { Identity } from "./types";
import { dcPaths, ensureDirs, loadJson, saveJson } from "./config";

function slug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "node";
}

/** Build a human address like "86-13-kali" (two numbers + hostname). */
export function generateCode(): string {
  const a = crypto.randomInt(10, 100);
  const b = crypto.randomInt(10, 100);
  const host = slug(os.hostname()).slice(0, 16);
  return `${a}-${b}-${host}`;
}

export function loadOrCreateIdentity(): Identity {
  const paths = ensureDirs(dcPaths());
  const existing = loadJson<Identity | null>(paths.identity, null);
  if (existing && existing.id && existing.code) return existing;

  const identity: Identity = {
    id: crypto.randomUUID(),
    code: process.env.DC_CODE || generateCode(),
    name: process.env.DC_NAME || os.hostname(),
    createdAt: Date.now(),
  };
  saveJson(paths.identity, identity);
  return identity;
}
