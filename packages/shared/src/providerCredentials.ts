const CREDENTIAL_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bBearer\s+\S+/giu, replacement: "[redacted]" },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]+/gu, replacement: "[redacted]" },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/gu, replacement: "[redacted]" },
  { pattern: /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/gu, replacement: "[redacted]" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/gu, replacement: "[redacted]" },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]+/gu, replacement: "[redacted]" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/gu, replacement: "[redacted]" },
  { pattern: /\bAIza[A-Za-z0-9_-]{35}\b/gu, replacement: "[redacted]" },
  {
    pattern: /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu,
    replacement: "[redacted]",
  },
];

/** Redacts recognized provider credential formats without rewriting ordinary text. */
export function redactProviderCredentials(text: string): string {
  let redacted = text;
  for (const { pattern, replacement } of CREDENTIAL_RULES) {
    pattern.lastIndex = 0;
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

const TOKEN_CONTINUATION = /^[A-Za-z0-9_-]/u;
const MAX_JWT_CANDIDATE = 512;
const TOKEN_STARTS = [
  { prefix: "sk-ant-", minimum: 1 },
  { prefix: "sk-", minimum: 16 },
  { prefix: "ghp_", minimum: 20 },
  { prefix: "gho_", minimum: 20 },
  { prefix: "ghs_", minimum: 20 },
  { prefix: "ghu_", minimum: 20 },
  { prefix: "ghr_", minimum: 20 },
  { prefix: "github_pat_", minimum: 20 },
  { prefix: "xox", minimum: 3 },
  { prefix: "AKIA", minimum: 16 },
  { prefix: "AIza", minimum: 35 },
] as const;
const MAX_PENDING_CANDIDATE = 48;

function unfinishedCredentialStart(
  text: string,
  completeMatches: ReadonlyArray<{ readonly index: number; readonly length: number }>,
): number | undefined {
  let wordStart = text.length;
  while (wordStart > 0 && !/\s/u.test(text[wordStart - 1]!)) wordStart -= 1;
  const jwtStart = text.indexOf("eyJ", wordStart);
  if (
    jwtStart >= wordStart &&
    (jwtStart === 0 || !/[A-Za-z0-9_]/u.test(text[jwtStart - 1]!)) &&
    !completeMatches.some(
      (match) => jwtStart >= match.index && jwtStart < match.index + match.length,
    )
  )
    return jwtStart;
  const jwtPartial = /\bey?$/u.exec(text);
  if (
    jwtPartial &&
    !completeMatches.some(
      (match) => jwtPartial.index >= match.index && text.length <= match.index + match.length,
    )
  )
    return jwtPartial.index;

  const firstPossibleStart = Math.max(0, text.length - MAX_PENDING_CANDIDATE);
  for (let start = firstPossibleStart; start < text.length; start += 1) {
    if (
      completeMatches.some((match) => start >= match.index && start < match.index + match.length)
    ) {
      continue;
    }
    if (start > 0 && /[A-Za-z0-9_]/u.test(text[start - 1]!)) continue;
    const tail = text.slice(start);
    const lowerTail = tail.toLowerCase();
    const bearer = "bearer";
    if (lowerTail.length < bearer.length && bearer.startsWith(lowerTail)) return start;
    if (lowerTail.startsWith(bearer)) {
      const afterPrefix = tail.slice(bearer.length);
      if (
        !afterPrefix ||
        (/^\s+$/u.test(afterPrefix) && afterPrefix.length < MAX_PENDING_CANDIDATE)
      )
        return start;
    }
    for (const token of TOKEN_STARTS) {
      const prefixLength = Math.min(tail.length, token.prefix.length);
      if (
        tail.slice(0, prefixLength).toLowerCase() !==
        token.prefix.slice(0, prefixLength).toLowerCase()
      ) {
        continue;
      }
      if (tail.length < token.prefix.length) return start;
      const body = tail.slice(token.prefix.length).match(/^[A-Za-z0-9_-]*/u)?.[0] ?? "";
      const minimum = token.prefix === "xox" ? 5 : token.minimum;
      if (body.length < minimum && body.length === tail.length - token.prefix.length) return start;
    }
  }
  return undefined;
}

/** Redacts credentials across provider frames while holding only possible prefixes. */
export function createProviderCredentialStreamRedactor(): {
  write(text: string): string;
  flush(): string;
} {
  let pending = "";
  let continuingToken = false;
  let continuationPattern = TOKEN_CONTINUATION;

  const flush = (): string => {
    const text = pending;
    pending = "";
    continuingToken = false;
    continuationPattern = TOKEN_CONTINUATION;
    return redactProviderCredentials(text);
  };

  return {
    write(text) {
      let combined = pending + text;
      pending = "";
      if (continuingToken) {
        while (combined && continuationPattern.test(combined[0]!)) combined = combined.slice(1);
        if (!combined) return "";
        continuingToken = false;
        continuationPattern = TOKEN_CONTINUATION;
      }

      const completeMatches: Array<{ index: number; length: number }> = [];
      for (const { pattern } of CREDENTIAL_RULES) {
        pattern.lastIndex = 0;
        for (const match of combined.matchAll(pattern)) {
          completeMatches.push({ index: match.index, length: match[0].length });
        }
      }
      const unfinished = unfinishedCredentialStart(combined, completeMatches);

      if (unfinished !== undefined && combined.slice(unfinished).length >= MAX_JWT_CANDIDATE) {
        const candidate = combined.slice(unfinished);
        if (candidate.toLowerCase().startsWith("eyj")) {
          const delimiter = candidate.search(/\s/u);
          const rest = delimiter < 0 ? "" : candidate.slice(delimiter);
          continuingToken = delimiter < 0;
          continuationPattern = /^\S/u;
          return `${redactProviderCredentials(combined.slice(0, unfinished))}[redacted]${rest}`;
        }
      }
      const safe = unfinished === undefined ? combined : combined.slice(0, unfinished);
      if (unfinished !== undefined) pending = combined.slice(unfinished);

      let redacted = safe;
      for (const [index, { pattern, replacement }] of CREDENTIAL_RULES.entries()) {
        pattern.lastIndex = 0;
        for (const match of safe.matchAll(pattern)) {
          if (match.index + match[0].length === safe.length) {
            continuingToken = true;
            continuationPattern = index === 0 ? /^\S/u : TOKEN_CONTINUATION;
          }
        }
        pattern.lastIndex = 0;
        redacted = redacted.replace(pattern, replacement);
      }
      return redacted;
    },
    flush,
  };
}
