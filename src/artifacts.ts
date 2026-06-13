import {mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import type {Packet} from "./packet.js";
import {renderMarkdown} from "./render.js";

export interface WrittenArtifacts {
    jsonPath: string;
    markdownPath: string;
}

/** Write the canonical packet + markdown twin under <workspace>/.baton/. */
export function writePacketArtifacts(workspaceDir: string, packet: Packet): WrittenArtifacts {
    const dir = join(workspaceDir, ".baton");
    mkdirSync(dir, {recursive: true});

    const jsonPath = join(dir, "handoff.json");
    const markdownPath = join(dir, "HANDOFF.md");

    writeFileSync(jsonPath, `${JSON.stringify(packet, null, 2)}\n`);
    writeFileSync(markdownPath, `${renderMarkdown(packet)}\n`);

    return {jsonPath, markdownPath};
}
