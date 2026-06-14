import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {PacketSchema, type Packet} from "./packet.js";
import {renderMarkdown} from "./render.js";

export interface WrittenArtifacts {
    jsonPath: string;
    markdownPath: string;
}

/** Write the canonical packet + markdown twin under <workspace>/.memento/. */
export function writePacketArtifacts(workspaceDir: string, packet: Packet): WrittenArtifacts {
    const dir = join(workspaceDir, ".memento");
    mkdirSync(dir, {recursive: true});

    const jsonPath = join(dir, "handoff.json");
    const markdownPath = join(dir, "HANDOFF.md");

    writeFileSync(jsonPath, `${JSON.stringify(packet, null, 2)}\n`);
    writeFileSync(markdownPath, `${renderMarkdown(packet)}\n`);

    return {jsonPath, markdownPath};
}

/**
 * Read the workspace's current packet. Missing → undefined; present but
 * unparseable/invalid → throws (a corrupt packet must be surfaced to whoever
 * is about to resume from it, not silently ignored).
 */
export function loadPacket(workspaceDir: string): Packet | undefined {
    const path = join(workspaceDir, ".memento", "handoff.json");

    if (!existsSync(path)) {
        return undefined;
    }

    return PacketSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export interface ChainLink {
    taskId: string;
    parent: string;
    seq: number;
}

/**
 * Packet-chain continuity (spec §5.1/§8.1): when a packet already exists in
 * the workspace, the next compile continues its chain — same taskId, parent
 * pointing at the previous packet, seq incremented. An unreadable or invalid
 * prior packet starts a fresh chain rather than failing the compile.
 */
export function chainFromPrior(workspaceDir: string): ChainLink | undefined {
    const path = join(workspaceDir, ".memento", "handoff.json");

    if (!existsSync(path)) {
        return undefined;
    }

    try {
        const prior = PacketSchema.parse(JSON.parse(readFileSync(path, "utf8")));

        return {
            taskId: prior.packet.taskId,
            parent: prior.packet.id,
            seq: prior.packet.seq + 1,
        };
    } catch {
        return undefined;
    }
}
