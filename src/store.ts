// D1 settings 读写 + B 站 Cookie 加解密存取。
// Cookie 明文只在内存中短暂存在：不回显、不打日志、不进 RSS。

import type { Env } from "./types.ts";
import { decryptText, encryptText } from "./util.ts";

export async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(key, value)
    .run();
}

export async function deleteSetting(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

const COOKIE_KEY = "bili_cookie_enc";

export async function saveBiliCookie(env: Env, cookie: string): Promise<void> {
  const enc = await encryptText(env.ENCRYPTION_KEY, cookie.trim());
  await setSetting(env, COOKIE_KEY, enc);
}

export async function loadBiliCookie(env: Env): Promise<string | null> {
  const enc = await getSetting(env, COOKIE_KEY);
  if (!enc) return null;
  try {
    return await decryptText(env.ENCRYPTION_KEY, enc);
  } catch {
    return null; // 密钥轮换/数据损坏时按未设置处理，不抛错泄露细节
  }
}

export async function hasBiliCookie(env: Env): Promise<boolean> {
  return (await getSetting(env, COOKIE_KEY)) !== null;
}

const GH_TOKEN_KEY = "gh_dispatch_token_enc";

export async function saveGhToken(env: Env, token: string): Promise<void> {
  const enc = await encryptText(env.ENCRYPTION_KEY, token.trim());
  await setSetting(env, GH_TOKEN_KEY, enc);
}

export async function loadGhToken(env: Env): Promise<string | null> {
  const enc = await getSetting(env, GH_TOKEN_KEY);
  if (enc) {
    try { return await decryptText(env.ENCRYPTION_KEY, enc); } catch { /* fall through */ }
  }
  return env.GH_DISPATCH_TOKEN?.trim() || null;
}

export async function hasGhToken(env: Env): Promise<boolean> {
  return (await loadGhToken(env)) !== null;
}

export async function deleteGhToken(env: Env): Promise<void> {
  await deleteSetting(env, GH_TOKEN_KEY);
}
