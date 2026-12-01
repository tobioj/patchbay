// GET /api/settings — settings, whether API keys are configured (never the keys themselves), and
// the models you can use: DeepSeek's, GLM's, the Claude models your Claude key can use, and your
// server's model.
// POST /api/settings — save settings.
import { claudeModels } from "@/lib/claude";
import { DEEPSEEK_MODELS, GLM_MODELS, serverModelId, serverModelInfo } from "@/lib/models";
import { secretStatus } from "@/lib/secrets";
import { DEFAULT_SYSTEM_PROMPT, getSettings, saveSettings } from "@/lib/storage";

export async function GET() {
  const [settings, key, claudeKey, glmKey, serverSecret, searchKey, githubKey, claude] = await Promise.all([
    getSettings(),
    secretStatus("deepseek"),
    secretStatus("anthropic"),
    secretStatus("glm"),
    secretStatus("server"),
    secretStatus("tavily"),
    secretStatus("github"),
    claudeModels().catch(() => []),
  ]);
  return Response.json({
    settings,
    key,
    claudeKey,
    glmKey,
    // Your server counts as set up once it's connected (it may not need a key); the hint is its key's.
    serverKey: { ...serverSecret, configured: !!(settings.server.url && settings.server.model) },
    searchKey,
    githubKey,
    models: { deepseek: DEEPSEEK_MODELS, claude, glm: GLM_MODELS, server: serverModels(settings.server) },
    defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
    platform: process.platform,
  });
}

function serverModels(server: { url: string; model: string; context: number }) {
  return server.url && server.model ? [serverModelInfo(serverModelId(server.model), server.model, server.context)] : [];
}

export async function POST(req: Request) {
  const patch = await req.json().catch(() => ({}));
  return Response.json({ settings: await saveSettings(patch) });
}
