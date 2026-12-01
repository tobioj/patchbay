// POST /api/settings/server — { url, key? } connects to your own server: finds its model and context
// window and checks the key (asking it for one token), then saves the address, model and key.
// Without a key, the saved one is used (a new Colab session only changes the address).
// DELETE /api/settings/server — forgets the server and its key.
import { checkSecret, getSecret, removeSecret, saveSecret, secretStatus } from "@/lib/secrets";
import { normalizeServerUrl, probeServer } from "@/lib/server";
import { saveServerConfig } from "@/lib/storage";

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { url?: unknown; key?: unknown };
  try {
    const url = normalizeServerUrl(typeof body.url === "string" ? body.url : "");
    const newKey = typeof body.key === "string" && body.key.trim() ? checkSecret("server", body.key) : null;
    const key = newKey ?? (await getSecret("server")).key;
    const found = await probeServer(url, key);
    if (newKey) await saveSecret("server", newKey);
    const settings = await saveServerConfig({ url, model: found.model, context: found.context });
    const status = await secretStatus("server");
    return Response.json({ ok: true, server: settings.server, contextKnown: found.contextKnown, status: { ...status, configured: true } });
  } catch (e) {
    return Response.json({ ok: false, error: (e as Error).message });
  }
}

export async function DELETE() {
  const status = await removeSecret("server");
  await saveServerConfig({ url: "", model: "", context: 0 });
  return Response.json({ ...status, configured: false });
}
