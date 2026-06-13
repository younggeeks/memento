/**
 * Secret redaction (spec §9.2). Runs over every narrative/outcome string
 * before a packet is sealed. Secrets never travel: transcripts routinely
 * contain pasted tokens and tool-echoed env values.
 */

interface RedactionRule {
    id: string;
    pattern: RegExp;
    /** Replacement preserving enough shape to stay readable. */
    replace: (match: RegExpExecArray) => string;
}

const RULES: RedactionRule[] = [
    {
        id: "pem",
        pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
        replace: () => "[REDACTED:pem]",
    },
    {
        id: "aws-key",
        pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
        replace: () => "[REDACTED:aws-key]",
    },
    {
        id: "github-token",
        pattern: /\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g,
        replace: () => "[REDACTED:github-token]",
    },
    {
        id: "slack-token",
        pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
        replace: () => "[REDACTED:slack-token]",
    },
    {
        id: "jwt",
        pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
        replace: () => "[REDACTED:jwt]",
    },
    {
        id: "bearer",
        pattern: /\b[Bb]earer\s+[A-Za-z0-9._~+/=-]{20,}/g,
        replace: () => "Bearer [REDACTED:bearer]",
    },
    {
        id: "assignment",
        // KEY=value / SECRET: "value" style assignments; keeps the name,
        // redacts the value. Requires a secret-ish name to avoid false hits.
        pattern: /\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*)\s*[=:]\s*['"]?([^\s'"]{8,})['"]?/g,
        replace: (match) => `${match[1]}=[REDACTED:assignment]`,
    },
];

export interface RedactionResult {
    text: string;
    count: number;
    rulesHit: string[];
}

export function redactText(text: string): RedactionResult {
    let out = text;
    let count = 0;
    const rulesHit = new Set<string>();

    for (const rule of RULES) {
        out = out.replace(rule.pattern, (...args) => {
            count += 1;
            rulesHit.add(rule.id);
            // Rebuild an exec-style array for the replace callback.
            const match = args.slice(0, -2) as unknown as RegExpExecArray;
            return rule.replace(match);
        });
    }

    return {text: out, count, rulesHit: [...rulesHit]};
}

export interface DeepRedactionResult<T> {
    value: T;
    count: number;
    rulesHit: string[];
}

/** Walk any JSON-ish value and redact every string in place (copy-on-write). */
export function redactDeep<T>(value: T): DeepRedactionResult<T> {
    let count = 0;
    const rulesHit = new Set<string>();

    const walk = (node: unknown): unknown => {
        if (typeof node === "string") {
            const result = redactText(node);
            count += result.count;
            result.rulesHit.forEach((rule) => rulesHit.add(rule));
            return result.text;
        }

        if (Array.isArray(node)) {
            return node.map(walk);
        }

        if (node !== null && typeof node === "object") {
            const out: Record<string, unknown> = {};

            for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
                out[key] = walk(val);
            }

            return out;
        }

        return node;
    };

    return {value: walk(value) as T, count, rulesHit: [...rulesHit]};
}

export const REDACTION_RULE_IDS = RULES.map((rule) => rule.id);
