import { afterEach, describe, expect, it, vi } from "vitest";

import { CLAUDE_CODE_OAUTH_TOKEN_ENV } from "../../src/credential.ts";
import { ClaudeAuthError } from "../../src/oauth.ts";
import { claudeOAuth } from "../../src/provider.ts";

const signal = () => new AbortController().signal;

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("Anthropic OAuth override", () => {
	it("imports an explicitly selected setup token", async () => {
		vi.stubEnv(CLAUDE_CODE_OAUTH_TOKEN_ENV, "sk-ant-oat01-env-fixture");
		const credential = await claudeOAuth().login({
			signal: signal(),
			onSelect: async () => "setup_token",
			onPrompt: async () => "",
			onAuth: () => {},
			onDeviceCode: () => {},
		});
		expect(credential).toMatchObject({ access: "sk-ant-oat01-env-fixture", refresh: "" });
	});

	it.each(["sk-ant-api03-key", '"sk-ant-oat01-secret"', "sk-ant-oat01-secret\nother"])(
		"rejects invalid imported setup tokens without exposing them",
		async (token) => {
			vi.stubEnv(CLAUDE_CODE_OAUTH_TOKEN_ENV, token);
			const result = claudeOAuth().login({
				signal: signal(),
				onSelect: async () => "setup_token",
				onPrompt: async () => "",
				onAuth: () => {},
				onDeviceCode: () => {},
			});
			await expect(result).rejects.toThrow(ClaudeAuthError);
			await expect(result).rejects.not.toThrow(token);
		},
	);

	it("retries invalid copy-code input and exchanges a valid code", async () => {
		let state = "";
		let prompts = 0;
		const progress: string[] = [];
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }));
		const credential = await claudeOAuth().login({
			onSelect: async () => "copy_code",
			onPrompt: async () => (++prompts === 1 ? "bad#wrong-state" : `valid#${state}`),
			onAuth: ({ url }) => {
				state = new URL(url).searchParams.get("state") ?? "";
			},
			onProgress: (message) => progress.push(message),
			onDeviceCode: () => {},
		});
		expect(credential).toMatchObject({ access: "access", refresh: "refresh" });
		expect(prompts).toBe(2);
		expect(progress).toEqual(
			expect.arrayContaining([expect.stringMatching(/different request/), expect.stringMatching(/Exchanging/)]),
		);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("rejects a cancelled selection", async () => {
		await expect(
			claudeOAuth().login({
				onSelect: async () => undefined,
				onPrompt: async () => "",
				onAuth: () => {},
				onDeviceCode: () => {},
			}),
		).rejects.toThrow(ClaudeAuthError);
	});

	it("cancels login while the method selector is waiting", async () => {
		const controller = new AbortController();
		const selection = Promise.withResolvers<string>();
		const opened = Promise.withResolvers<void>();
		const showAuth = vi.fn();
		const result = claudeOAuth().login({
			signal: controller.signal,
			onSelect: () => {
				opened.resolve();
				return selection.promise;
			},
			onPrompt: async () => "",
			onAuth: showAuth,
			onDeviceCode: () => {},
		});

		await opened.promise;
		controller.abort(new Error("Login cancelled"));
		await expect(result).rejects.toThrow("Login cancelled");
		selection.resolve("browser");
		await Promise.resolve();
		expect(showAuth).not.toHaveBeenCalled();
	});

	it("ignores late manual input after a browser callback wins", async () => {
		const localFetch = globalThis.fetch;
		const exchange = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }));
		let link = "";
		let resolveInput: (value: string) => void = () => {};
		let callback: Promise<Response> | undefined;
		let prompts = 0;
		const result = claudeOAuth().login({
			onSelect: async () => "browser",
			onAuth: ({ url }) => {
				link = url;
			},
			onPrompt: () => {
				prompts++;
				const url = new URL(link);
				const target = new URL(url.searchParams.get("redirect_uri") ?? "");
				expect(target.hostname).toBe("localhost");
				target.searchParams.set("code", "browser-code");
				target.searchParams.set("state", url.searchParams.get("state") ?? "");
				callback = localFetch(target);
				return new Promise<string>((resolve) => {
					resolveInput = resolve;
				});
			},
			onDeviceCode: () => {},
		});
		expect(await result).toMatchObject({ access: "access" });
		await callback;
		resolveInput("bad#wrong-state");
		await Promise.resolve();
		expect(prompts).toBe(1);
		expect(exchange).toHaveBeenCalledOnce();
		const body = JSON.parse(String(exchange.mock.calls[0]?.[1]?.body));
		expect(body.code).toBe("browser-code");
	});

	it("ignores manual input arriving after cancellation through Pi callbacks", async () => {
		const controller = new AbortController();
		let resolveInput: (value: string) => void = () => {};
		let promptStarted: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			promptStarted = resolve;
		});
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected token exchange"));
		const result = claudeOAuth().login({
			signal: controller.signal,
			onSelect: async () => "copy_code",
			onPrompt: () => {
				promptStarted();
				return new Promise<string>((resolve) => {
					resolveInput = resolve;
				});
			},
			onAuth: () => {},
			onDeviceCode: () => {},
		});
		await started;
		controller.abort(new Error("cancelled"));
		await expect(result).rejects.toThrow(/cancelled/);
		resolveInput("late-code");
		await Promise.resolve();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("validates nonrefreshable setup credentials before returning a key", () => {
		const oauth = claudeOAuth();
		expect(oauth.getApiKey({ access: "sk-ant-oat01-token\n", refresh: "", expires: 1 })).toBe("sk-ant-oat01-token");
		expect(() => oauth.getApiKey({ access: "sk-ant-oat01-secret\nother", refresh: "", expires: 1 })).toThrow(
			ClaudeAuthError,
		);
		expect(oauth.getApiKey({ access: "opaque", refresh: "refresh", expires: 1 })).toBe("opaque");
	});

	it("refreshes rotating credentials and retains an omitted refresh token", async () => {
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json({ access_token: "next", refresh_token: "rotated", expires_in: 3600 }))
			.mockResolvedValueOnce(Response.json({ access_token: "next", expires_in: 3600 }));
		const credential = { access: "old", refresh: "refresh", expires: 1 };
		expect(await claudeOAuth().refreshToken(credential, signal())).toMatchObject({
			access: "next",
			refresh: "rotated",
		});
		expect(await claudeOAuth().refreshToken(credential, signal())).toMatchObject({
			access: "next",
			refresh: "refresh",
		});
	});

	it("refuses to refresh a setup token and propagates cancellation", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			init?.signal?.throwIfAborted();
			return Response.json({});
		});
		await expect(
			claudeOAuth().refreshToken({ access: "sk-ant-oat01-token", refresh: "", expires: 1 }, signal()),
		).rejects.toThrow(/cannot be refreshed/);
		expect(fetch).not.toHaveBeenCalled();
		await expect(
			claudeOAuth().refreshToken(
				{ access: "old", refresh: "refresh", expires: 1 },
				AbortSignal.abort(new Error("cancelled")),
			),
		).rejects.toThrow(/cancelled/);
	});
});
