// Your own server: any server with an OpenAI-compatible chat API (llama.cpp's llama-server, vLLM,
// Ollama…), on this computer, on your network, or reached through a tunnel (e.g. a model on Google
// Colab). It serves one model. Its address and model are in Settings; its access key, if it has one,
// is kept like the other keys (see secrets.ts) and only ever goes to that address.
import "server-only";
import OpenAI, { APIConnectionError, APIError } from "openai";
import { cleanTitle, TITLE_SYSTEM, titleRequest } from "./conversation";
import { DEFAULT_SERVER_CONTEXT } from "./models";
import { forgetCachedSecret, getSecret } from "./secrets";
import { getSettings } from "./storage";
import type { ServerConfig } from "./types";

// Plain http is only accepted where the key can't be read on the way: this computer, a home or office
// network, or a Tailscale-style private network (100.64.0.0/10). Anything else needs https.
function privateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

// The server's base address, from whatever was pasted: "x.trycloudflare.com", "https://x/v1",
// "https://x/v1/chat/completions"… all become "https://x".
export function normalizeServerUrl(raw: string): string {
  let s = raw.trim();
  if (!s) throw new Error("Paste your server's address.");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `${privateHost(s.split(/[:/]/)[0]) ? "http" : "https"}://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error("That doesn't look like a web address.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("The address must start with https://");
  if (u.username || u.password) throw new Error("Put the access key in its own box, not in the address.");
  if (u.protocol === "http:" && !privateHost(u.hostname)) {
    throw new Error("Use an https:// address. Plain http is only allowed for this computer or your own network, because the key would travel unencrypted.");
  }
  const path = u.pathname.replace(/\/+$/, "").replace(/\/v1(\/.*)?$/, "");
  return `${u.origin}${path}`;
}

// The client also knows the server's name for its model, which requests must use.
export class ServerClient extends OpenAI {
  constructor(
    readonly config: ServerConfig,
    key: string | null,
  ) {
    // llama-server without --api-key ignores the header, so a placeholder is fine when there's no key.
    // Requests never follow redirects: a redirect could hand the access key to another site.
    super({ apiKey: key || "none", baseURL: `${config.url}/v1`, maxRetries: 1, timeout: 15 * 60 * 1000, fetchOptions: { redirect: "error" } });
  }
  get modelName() {
    return this.config.model;
  }
}

export class NoServerError extends Error {
  constructor() {
    super("Your server isn't set up. Open Settings → AI providers → Your server and connect it, or switch this chat to another model.");
  }
}

export async function getServerClient(): Promise<ServerClient> {
  const { server } = await getSettings();
  if (!server.url || !server.model) throw new NoServerError();
  const { key } = await getSecret("server");
  return new ServerClient(server, key);
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function describeStatus(status: number | undefined, detail: string, host: string): string | null {
  if (status === 401 || status === 403) {
    forgetCachedSecret("server");
    return "Your server rejected the access key. Check it in Settings → Your server (it must match the server's --api-key).";
  }
  if (status === 503 && /loading/i.test(detail)) return "Your server is still loading the model. Try again in a moment.";
  if (status === 524) return "Your server took too long to start answering (tunnels give up after about 100 seconds). Try again, or summarize this chat to make it shorter.";
  if (status === 502 || status === 503 || status === 504 || status === 530) {
    return `${host} answered, but the server behind it isn't responding. Is your server (e.g. the Colab runtime) still running?`;
  }
  if (status === 404) return `There's no OpenAI-compatible API at ${host}. Check the address in Settings → Your server.`;
  if (status === 400 && /context|exceed|too long|n_ctx/i.test(detail)) {
    return "This chat is too long for your server's context window. Summarize it (the token meter's menu), start a new chat, or restart the server with a larger --ctx-size.";
  }
  return null;
}

// Turn failures into messages a person can act on.
export function friendlyServerError(err: unknown): string {
  if (err instanceof NoServerError) return err.message;
  if (err instanceof APIConnectionError) {
    return "Can't reach your server. Check it's running (and its tunnel, if it has one); a new Colab session gives a new address, so paste it in Settings → Your server.";
  }
  if (err instanceof APIError) {
    const detail = ((err.error as { message?: string } | undefined)?.message ?? err.message).replace(/^\d{3}\s+/, "");
    return describeStatus(err.status, detail, "Your server's address") ?? `Your server returned an error${err.status ? ` (${err.status})` : ""}: ${detail}`;
  }
  return err instanceof Error ? err.message : "Something went wrong.";
}

// Connect to a server: find its model and context window, and check the key works. Nothing is saved
// here; the caller saves what comes back.
export async function probeServer(url: string, key: string | null): Promise<{ model: string; context: number; contextKnown: boolean }> {
  const host = hostOf(url);
  const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
  const call = async (path: string, init: RequestInit = {}) => {
    try {
      return await fetch(`${url}${path}`, { ...init, headers: { ...headers, ...(init.headers as object) }, redirect: "error", signal: AbortSignal.timeout(60_000) });
    } catch (e) {
      const reason = (e as Error).name === "TimeoutError" ? "it didn't answer within a minute" : "the address doesn't answer";
      throw new Error(`Can't reach ${host}: ${reason}. Check the address, and that the server (and its tunnel) is running.`);
    }
  };
  const fail = async (res: Response): Promise<never> => {
    const text = await res.text().catch(() => "");
    let detail = text.slice(0, 300);
    try {
      detail = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? detail;
    } catch {}
    if (!key && (res.status === 401 || res.status === 403)) throw new Error("Your server needs an access key (its --api-key). Paste it in the key box.");
    throw new Error(describeStatus(res.status, detail, host) ?? `${host} returned an error (${res.status}): ${detail || res.statusText}`);
  };

  // 1. Which model it serves.
  const list = await call("/v1/models");
  if (!list.ok) await fail(list);
  const body = (await list.json().catch(() => null)) as { data?: { id?: string; max_model_len?: number }[] } | null;
  const first = body?.data?.find((m) => typeof m.id === "string" && m.id);
  if (!first?.id) throw new Error(`${host} didn't list any models. Is it an OpenAI-compatible server?`);

  // 2. Its context window: llama.cpp says in /props, vLLM in the model list. Others don't say.
  let context = typeof first.max_model_len === "number" ? first.max_model_len : 0;
  if (!context) {
    const props = await call("/props").catch(() => null);
    if (props?.ok) {
      const p = (await props.json().catch(() => null)) as { n_ctx?: number; default_generation_settings?: { n_ctx?: number } } | null;
      context = p?.default_generation_settings?.n_ctx ?? p?.n_ctx ?? 0;
    }
  }

  // 3. The key: some servers list their models without one, so ask for a single token.
  const chat = await call("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: first.id, messages: [{ role: "user", content: "Hi" }], max_tokens: 1, chat_template_kwargs: { enable_thinking: false } }),
  });
  if (!chat.ok) await fail(chat);

  return { model: first.id, context: context || DEFAULT_SERVER_CONTEXT, contextKnown: context > 0 };
}

// The chat's title, from the same model, without thinking.
export async function serverTitle(client: ServerClient, userText: string, replyText: string): Promise<string | null> {
  try {
    const res = await client.chat.completions.create({
      model: client.modelName,
      max_tokens: 30,
      temperature: 0.2,
      messages: [
        { role: "system", content: TITLE_SYSTEM },
        { role: "user", content: titleRequest(userText, replyText) },
      ],
      ...({ chat_template_kwargs: { enable_thinking: false } } as object),
    });
    return cleanTitle(res.choices[0]?.message?.content ?? "");
  } catch {
    return null;
  }
}
