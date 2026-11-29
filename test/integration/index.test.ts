import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DefaultResourceLoader, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

import claudeExtension from "../../src/index.ts";

it("registers the Claude provider, command, and card renderer with Pi", async () => {
	const dir = await mkdtemp(join(tmpdir(), "claude-extension-smoke-"));
	try {
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			settingsManager: SettingsManager.inMemory(),
			extensionFactories: [claudeExtension],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});

		await loader.reload();
		const { errors, extensions, runtime } = loader.getExtensions();
		expect(errors).toEqual([]);
		expect(extensions).toHaveLength(1);
		expect(extensions[0]?.commands.has("claude")).toBe(true);
		expect(extensions[0]?.entryRenderers?.has("claude-card")).toBe(true);
		expect(runtime.pendingProviderRegistrations.map(({ name }) => name)).toEqual(["anthropic"]);
		const registration = runtime.pendingProviderRegistrations[0];
		if (!registration) throw new Error("Missing OAuth registration");
		expect(Object.keys(registration.config)).toEqual(["oauth"]);
		const models = await ModelRuntime.create({
			authPath: join(dir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(dir, "models.json"),
			refreshOnCreate: false,
		});
		const catalog = models.getModels("anthropic");
		models.registerProvider(registration.name, registration.config);
		expect(models.getModels("anthropic")).toEqual(catalog);
		expect(models.getProvider("anthropic")?.auth.oauth?.isSubscription).toBe(true);
		expect(
			(
				await models.getAuth("anthropic", {
					env: { ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-ambient", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-legacy" },
				})
			)?.auth.apiKey,
		).toBe("sk-ant-oat01-ambient");
		await models.setRuntimeApiKey("anthropic", "sk-ant-api03-fixture");
		expect(
			(await models.getAuth("anthropic", { env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-legacy" } }))?.auth.apiKey,
		).toBe("sk-ant-api03-fixture");
		await models.removeRuntimeApiKey("anthropic");
		const old = process.env.CLAUDE_CODE_OAUTH_TOKEN;
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-import";
		try {
			const credential = await models.login("anthropic", "oauth", {
				signal: new AbortController().signal,
				prompt: async (prompt) => (prompt.type === "select" ? "setup_token" : ""),
				notify: () => {},
			});
			expect(credential).toMatchObject({ type: "oauth", access: "sk-ant-oat01-import", refresh: "" });
			expect((await models.getAuth("anthropic"))?.auth.apiKey).toBe("sk-ant-oat01-import");
		} finally {
			if (old === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
			else process.env.CLAUDE_CODE_OAUTH_TOKEN = old;
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
