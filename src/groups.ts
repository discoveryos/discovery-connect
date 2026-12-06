import crypto from "node:crypto";
import { Group, GroupSummary, Member } from "./types";
import { loadJson, saveJson } from "./config";

const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I/O/0/1 ambiguity

function randomGroupId(): string {
  const bytes = crypto.randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return out;
}

export function toSummary(g: Group): GroupSummary {
  return { id: g.id, name: g.name, adminId: g.adminId, adminCode: g.adminCode };
}

/** Local store of groups this node administers or belongs to. */
export class GroupStore {
  private groups: Group[];

  constructor(private file: string) {
    this.groups = loadJson<Group[]>(file, []);
  }

  private persist(): void {
    saveJson(this.file, this.groups);
  }

  list(): Group[] {
    return [...this.groups];
  }

  get(id: string): Group | undefined {
    const needle = id.trim().toUpperCase();
    return this.groups.find((g) => g.id.toUpperCase() === needle);
  }

  create(name: string, admin: Member): Group {
    let id = randomGroupId();
    let guard = 0;
    while (this.groups.some((g) => g.id === id) && guard++ < 100) id = randomGroupId();

    const group: Group = {
      id,
      name: name.trim() || `group-${id}`,
      adminId: admin.id,
      adminCode: admin.code,
      members: [admin],
      createdAt: Date.now(),
    };
    this.groups.push(group);
    this.persist();
    return group;
  }

  upsert(group: Group): Group {
    const idx = this.groups.findIndex((g) => g.id === group.id);
    if (idx >= 0) this.groups[idx] = group;
    else this.groups.push(group);
    this.persist();
    return group;
  }

  remove(id: string): boolean {
    const before = this.groups.length;
    this.groups = this.groups.filter((g) => g.id !== id);
    if (this.groups.length !== before) {
      this.persist();
      return true;
    }
    return false;
  }

  addMember(groupId: string, member: Member): boolean {
    const group = this.get(groupId);
    if (!group) return false;
    if (group.members.some((m) => m.id === member.id)) return false;
    group.members.push(member);
    this.persist();
    return true;
  }

  removeMember(groupId: string, memberId: string): boolean {
    const group = this.get(groupId);
    if (!group) return false;
    const before = group.members.length;
    group.members = group.members.filter((m) => m.id !== memberId);
    if (group.members.length !== before) {
      this.persist();
      return true;
    }
    return false;
  }

  isAdmin(group: Group, nodeId: string): boolean {
    return group.adminId === nodeId;
  }

  isMember(group: Group, nodeId: string): boolean {
    return group.members.some((m) => m.id === nodeId);
  }

  summaries(): GroupSummary[] {
    return this.groups.map(toSummary);
  }
}
