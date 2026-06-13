import {createHash, randomBytes} from "node:crypto";

/**
 * ULID-style identifiers: 10 chars of Crockford-base32 time + 16 chars of
 * randomness. Lexically sortable by creation time, no dependency needed.
 */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now: number = Date.now()): string {
    let time = now;
    let timePart = "";

    for (let i = 0; i < 10; i += 1) {
        timePart = CROCKFORD[time % 32] + timePart;
        time = Math.floor(time / 32);
    }

    const bytes = randomBytes(16);
    let randPart = "";

    for (let i = 0; i < 16; i += 1) {
        randPart += CROCKFORD[(bytes[i] ?? 0) % 32];
    }

    return timePart + randPart;
}

export const newTaskId = (): string => `task_${ulid()}`;
export const newPacketId = (): string => `cp_${ulid()}`;
export const newSessionId = (): string => `bses_${ulid()}`;

/**
 * Workspace identity (spec §5.1): hash of the git remote URL when one exists,
 * else the absolute repo path. Remote-derived ids are stable across machines,
 * which is what makes team handoff addressable.
 */
export function workspaceId(seed: string): string {
    return `ws_${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
}
