import { randomBytes, timingSafeEqual } from "node:crypto";

const pairingAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const pairingDm = new RegExp("^pair\\s+([" + pairingAlphabet + "]{6})$", "i");
const mixed = (code: string) => /[2-9]/.test(code) && /[A-HJ-NP-Z]/i.test(code);

export function generatePairingCode(): string {
  for (;;) {
    const code = Array.from(randomBytes(6), (byte) => pairingAlphabet[byte & 31]).join("");
    if (mixed(code)) return code;
  }
}

function parsePairingCode(text: string): string | undefined {
  const code = pairingDm.exec(text.trim())?.[1];
  return code && mixed(code) ? code : undefined;
}

export function matchesPairingCode(text: string, expectedCode: string): boolean {
  const code = parsePairingCode(text);
  if (!code) return false;
  const candidate = Buffer.from(code.toUpperCase(), "utf8");
  const expected = Buffer.from(expectedCode.trim().toUpperCase(), "utf8");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export function isPairingCodeDmText(text: string): boolean {
  return parsePairingCode(text) !== undefined;
}

export function isStandaloneDiscordDm(message: Record<string, unknown>): boolean {
  const { guild_id, type, message_reference, referenced_message } = message;
  return (
    guild_id === undefined &&
    (type === undefined || type === 0) &&
    (message_reference === undefined || message_reference === null) &&
    (referenced_message === undefined || referenced_message === null)
  );
}
