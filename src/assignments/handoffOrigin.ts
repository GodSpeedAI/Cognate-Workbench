// Where a handed-over step came from. The sender wrote every word of it, so it is untrusted: plain text,
// bounded, and a way back only when the address is an ordinary web address.

export interface HandoffOrigin {
  readonly caseTitle: string;
  readonly stepTitle: string;
  readonly returnUrl?: string;
}

const TITLE_LIMIT = 200;
const URL_LIMIT = 2000;

const title = (raw: unknown): string =>
  typeof raw !== "string" ? "" : [...raw.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()].slice(0, TITLE_LIMIT).join("");

export function safeReturnUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > URL_LIMIT) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return undefined;
  return url.href;
}

export function handoffOrigin(raw: unknown): HandoffOrigin | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const stepTitle = title(input.stepTitle);
  if (!stepTitle) return undefined;
  const returnUrl = safeReturnUrl(input.returnUrl);
  return { caseTitle: title(input.caseTitle), stepTitle, ...(returnUrl ? { returnUrl } : {}) };
}
