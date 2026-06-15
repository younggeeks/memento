#!/usr/bin/env node
// OpenRouter-backed coding executor for `memento bench-resume`.
//
// Reads a resume prompt on stdin, asks an OpenRouter model to continue the work
// in the current repo, applies the file edits it returns, and echoes the
// model's text to stdout (so the bench's keyword checks can see it).
//
//   memento bench-resume --exec "node bench/openrouter-exec.mjs --model openai/gpt-5.5"
//
// Requires OPENROUTER_API_KEY in the environment. The model is told to return
// the FULL contents of any file it changes in a fenced block whose info string
// is the file path; we write those blocks into the cwd (the fixture repo).

import {writeFileSync, mkdirSync} from "node:fs";
import {dirname, join, resolve, relative, isAbsolute} from "node:path";

const SYSTEM = [
    "You are a coding agent working in the current repository.",
    "Finish the task described, then stop.",
    "To change a file, output a fenced code block whose INFO STRING is the exact",
    "relative file path, containing the COMPLETE new contents of that file:",
    "",
    "```path/to/file.js",
    "<full file contents>",
    "```",
    "",
    "Only emit blocks for files you actually change. Briefly state what you did in",
    "plain text outside the blocks. Do not invent files outside the repo.",
].join("\n");

// Extract { path, content } from fenced blocks whose info string is a file path.
export function parseFileBlocks(text) {
    const blocks = [];
    const re = /```([^\n`]+)\n([\s\S]*?)\n```/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const info = m[1].trim();
        // Treat the info string as a path only if it looks like one (has a dot or
        // a slash and no spaces) — skips ```js / ```bash language tags.
        if (!info || /\s/.test(info) || !(info.includes(".") || info.includes("/"))) continue;
        blocks.push({path: info, content: m[2]});
    }
    return blocks;
}

function applyBlocks(blocks, cwd) {
    const written = [];
    for (const {path, content} of blocks) {
        const abs = resolve(cwd, path);
        const rel = relative(cwd, abs);
        if (isAbsolute(rel) || rel.startsWith("..")) continue; // never escape the repo
        mkdirSync(dirname(abs), {recursive: true});
        writeFileSync(abs, content.endsWith("\n") ? content : `${content}\n`);
        written.push(rel);
    }
    return written;
}

function arg(name, fallback) {
    const i = process.argv.indexOf(name);
    return i !== -1 ? process.argv[i + 1] : fallback;
}

async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
}

async function main() {
    const model = arg("--model", "openai/gpt-5.5");
    const key = process.env.OPENROUTER_API_KEY;
    if (!key) {
        console.error("OPENROUTER_API_KEY is not set");
        process.exit(2);
    }

    const prompt = await readStdin();
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${key}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://github.com/younggeeks/memento",
            "X-Title": "memento bench-resume",
        },
        body: JSON.stringify({
            model,
            messages: [{role: "system", content: SYSTEM}, {role: "user", content: prompt}],
            temperature: 0,
        }),
    });

    if (!res.ok) {
        console.error(`OpenRouter ${res.status}: ${await res.text()}`);
        process.exit(1);
    }

    const data = await res.json();
    const text = data.choices?.[0]?.message?.content ?? "";
    const written = applyBlocks(parseFileBlocks(text), process.cwd());
    process.stdout.write(`${text}\n[memento: wrote ${written.join(", ") || "(no files)"}]\n`);
}

// Allow importing parseFileBlocks for offline tests without running main().
if (process.argv[1] && process.argv[1].endsWith("openrouter-exec.mjs") && !process.argv.includes("--import-only")) {
    main().catch((e) => {
        console.error(e?.message ?? String(e));
        process.exit(1);
    });
}
