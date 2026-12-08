import crypto from "node:crypto";
import type { Request, Response } from "express";
import { parseCookies } from "./auth.js";

export const PENDING_2FA_COOKIE_NAME = "cc_2fa_pending";
const PENDING_2FA_TTL_SECONDS = 10 * 60; // 10 minutos
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function getPendingSecret(): string {
  const secret = (process.env.JWT_SECRET || "").trim();
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("CRITICAL: JWT_SECRET environment variable is required in production.");
    }
    return "dev-only-cuadre-caja-ephemeral-secret";
  }
  return secret;
}

export function generateTotpSecret(numBytes = 20): string {
  const buf = crypto.randomBytes(numBytes);
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateHotp(secret: string, counter: number): string {
  const key = base32Decode(secret);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1000000;
  return String(code).padStart(6, "0");
}

export function verifyTotpCode(secret: string, code: string, window = 1): boolean {
  const cleanCode = String(code || "").replace(/\s+/g, "").trim();
  if (!/^\d{6}$/.test(cleanCode) || !secret) return false;
  const step = Math.floor(Date.now() / 1000 / 30);
  const actualBuf = Buffer.from(cleanCode, "utf8");
  for (let delta = -window; delta <= window; delta++) {
    const expected = generateHotp(secret, step + delta);
    const expectedBuf = Buffer.from(expected, "utf8");
    if (crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

export function buildOtpAuthUri(issuer: string, accountEmail: string, secret: string): string {
  const label = encodeURIComponent(`${issuer}:${accountEmail}`);
  const iss = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${iss}&algorithm=SHA1&digits=6&period=30`;
}

export interface Pending2faPayload {
  purpose: "pending_2fa";
  id: string;
  email: string;
  iat: number;
  exp: number;
}

export function signPending2faToken(user: { id: string; email: string }): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      purpose: "pending_2fa",
      id: user.id,
      email: user.email,
      iat: now,
      exp: now + PENDING_2FA_TTL_SECONDS,
    })
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const sig = crypto.createHmac("sha256", getPendingSecret()).update(signingInput).digest("base64url");
  return `${signingInput}.${sig}`;
}

export function verifyPending2faToken(token: string): Pending2faPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const expected = crypto.createHmac("sha256", getPendingSecret()).update(`${h}.${p}`).digest();
    const actual = Buffer.from(s, "base64url");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
    const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Pending2faPayload;
    if (payload.purpose !== "pending_2fa") return null;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function setPending2faCookie(req: Request, res: Response, token: string): void {
  const isHttps =
    process.env.NODE_ENV === "production" ||
    req.secure ||
    req.headers["x-forwarded-proto"] === "https";
  const parts = [
    `${PENDING_2FA_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${PENDING_2FA_TTL_SECONDS}`,
  ];
  if (isHttps) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

export function clearPending2faCookie(req: Request, res: Response): void {
  const isHttps =
    process.env.NODE_ENV === "production" ||
    req.secure ||
    req.headers["x-forwarded-proto"] === "https";
  const parts = [
    `${PENDING_2FA_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (isHttps) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

export function extractPending2faCookie(req: Request): string | null {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[PENDING_2FA_COOKIE_NAME] || null;
}
