/**
 * Amazon Bedrock Native Language Model Provider
 * Implements VSCode's LanguageModelChatProvider using Amazon Bedrock's native
 * Converse API (bedrock-runtime, via @aws-sdk/client-bedrock-runtime).
 *
 * This is a separate Amazon Bedrock endpoint from Mantle (see MantleProvider in
 * mantleProvider.ts) — broader region coverage, AWS-credential-only auth, and
 * full Anthropic Claude support (Claude is not available through Mantle's Chat
 * Completions API on any Amazon Bedrock endpoint).
 */

import * as vscode from "vscode";
import type { ParsedModelInfo } from "./types";
import { converseOnce, listNativeBedrockModels } from "./bedrockNative";
import { ReasoningCache } from "./thinking";
import { isMissingCredentialsError } from "./awsAuth";
import { loadExternalMetadataForModels, type ExternalModelMetadata } from "./externalModelMetadata";
import { isMantleServedModelId, shouldLog, type LogLevel } from "./utils";
import { normalizeInferenceProfilePreference, type InferenceProfilePreference } from "./inferenceProfiles";

export class NativeBedrockProvider implements vscode.LanguageModelChatProvider {
	private readonly _onDidChangeLanguageModelChatInformation = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this._onDidChangeLanguageModelChatInformation.event;

	private _models: ParsedModelInfo[] | null = null;
	private readonly reasoningCache = new ReasoningCache();
	/** Reason the most recent model discovery failed, if it did (read by the Test Connection button). */
	lastDiscoveryError: string | undefined;
	/** True when the most recent discovery failed only because AWS credentials aren't available yet (not signed in). */
	discoveryNeedsSignIn = false;
	private _nativeToolSupport = new Map<string, boolean>();
	private _externalMetaByModelId: Map<string, ExternalModelMetadata> | null = null;
	private _externalMetaLoadedAt = 0;

	constructor(
		private readonly config: vscode.WorkspaceConfiguration,
		private readonly userAgent: string,
		private readonly output: vscode.OutputChannel,
		private readonly globalState: vscode.Memento
	) {}

	private externalMetadataSource(): string {
		return this.config.get<string>("modelMetadataSource", "none");
	}


	private externalMetadataCacheHours(): number {
		return this.config.get<number>("modelMetadataCacheHours", 24);
	}

	private shouldUseExternalMetadata(): boolean {
		const src = (this.externalMetadataSource() ?? "").toLowerCase().trim();
		return src !== "none";
	}

	private async ensureExternalMetadataLoaded(modelIds: string[], region: string): Promise<void> {
		if (!this.shouldUseExternalMetadata()) {
			this._externalMetaByModelId = new Map();
			return;
		}

		// Avoid repeated fetches within a short window in a single session.
		const cacheMs = Math.max(0, this.externalMetadataCacheHours()) * 60 * 60 * 1000;
		const recentlyLoaded = cacheMs > 0 && Date.now() - this._externalMetaLoadedAt < Math.min(cacheMs, 60_000);
		if (this._externalMetaByModelId && recentlyLoaded) {
			return;
		}

		this._externalMetaByModelId = await loadExternalMetadataForModels({
			memento: this.globalState,
			cacheKey: "aws-bedrock.externalModelMetadata.modelsDev.v1",
			cacheHours: this.externalMetadataCacheHours(),
			region,
			userAgent: this.userAgent,
			modelIds,
			logDebug: (m) => this.logDebug(m),
			logAlways: (m) => this.logAlways(m),
		});
		this._externalMetaLoadedAt = Date.now();
	}

	private applyExternalMetadata(model: ParsedModelInfo, meta: ExternalModelMetadata | undefined): void {
		if (!meta) {
			return;
		}

		// Token limits
		if (meta.maxOutputTokens) {
			model.maxOutputTokens = meta.maxOutputTokens;
		}
		if (meta.contextLength) {
			model.contextLength = meta.contextLength;
		}
		if (meta.maxInputTokens) {
			model.maxInputTokens = meta.maxInputTokens;
		}

		// Tool calling support (use as an initial signal; runtime probing will override)
		if (meta.toolCalling === true) {
			model.capabilities.supportsToolCalling = true;
		}
		// Vision support comes from Amazon Bedrock's own ListFoundationModels input modalities
		// (authoritative), so external metadata's vision flag is intentionally not applied here.
	}

	private logLevel(): LogLevel {
		return this.config.get<LogLevel>("logLevel", "info");
	}

	private shouldSendTools(): boolean {
		return this.config.get<boolean>("sendTools", true);
	}

	private shouldEmitPlaceholders(): boolean {
		return this.config.get<boolean>("emitPlaceholders", false);
	}

	/** Extended-thinking settings for converseOnce, or undefined when the user hasn't enabled it. */
	private thinkingOptions(): { budgetTokens: number; cache: ReasoningCache } | undefined {
		if (!this.config.get<boolean>("enableExtendedThinking", false)) {
			return undefined;
		}
		return {
			budgetTokens: this.config.get<number>("thinkingBudgetTokens", 4096),
			cache: this.reasoningCache,
		};
	}

	private promptCacheTtl(): "5m" | "1h" {
		return this.config.get<string>("promptCacheTtl", "5m") === "1h" ? "1h" : "5m";
	}

	private shouldEnablePromptCaching(): boolean {
		return this.config.get<boolean>("enablePromptCaching", true);
	}

	private shouldAssumeLongContextClaudeModels(): boolean {
		return this.config.get<boolean>("assumeLongContextClaudeModels", true);
	}

	private shouldHideMantleModelsFromNative(): boolean {
		return this.config.get<boolean>("hideMantleModelsFromNative", false);
	}

	private requestTimeoutMs(): number {
		return this.config.get<number>("requestTimeout", 120000);
	}

	private isNativeEnabled(): boolean {
		return this.config.get<boolean>("enableNative", true);
	}

	private awsProfile(): string | undefined {
		const profile = this.config.get<string>("awsProfile", "");
		return profile?.trim() ? profile.trim() : undefined;
	}

	private region(): string {
		return this.config.get<string>("region", "us-east-1");
	}

	private inferenceProfilePreference(): InferenceProfilePreference {
		return normalizeInferenceProfilePreference(this.config.get<string>("inferenceProfilePreference", "geographic"));
	}

	private inferenceProfileOverrides(): Record<string, string> {
		return this.config.get<Record<string, string>>("inferenceProfileOverrides", {}) ?? {};
	}

	private log(level: Exclude<LogLevel, "none">, message: string): void {
		if (!shouldLog(this.logLevel(), level)) {
			return;
		}
		const ts = new Date().toISOString();
		this.output.appendLine(`[${ts}] [${level.toUpperCase()}] ${message}`);
	}

	/** Verbose-tier logging: only shown when logLevel is "verbose". */
	private logDebug(message: string): void {
		this.log("verbose", message);
	}

	/** Info-tier logging: shown at "verbose" and "info" (the default). */
	private logAlways(message: string): void {
		this.log("info", message);
	}

	/**
	 * Provide available language models (called by VS Code for both initial discovery
	 * and subsequent refreshes; there is no separate "prepare" hook in the current API).
	 */
	async provideLanguageModelChatInformation(
		options: { silent: boolean },
		token: vscode.CancellationToken
	): Promise<vscode.LanguageModelChatInformation[]> {
		return this.fetchModels(options, token);
	}

	/**
	 * Fetch and return available language models
	 */
	private async fetchModels(
		options: { silent: boolean },
		_token: vscode.CancellationToken
	): Promise<vscode.LanguageModelChatInformation[]> {
		this.logDebug(`native provideLanguageModelChatInformation called, silent: ${options.silent}`);

		this.lastDiscoveryError = undefined;
		this.discoveryNeedsSignIn = false;
		if (!this.isNativeEnabled()) {
			if (!options.silent) {
				// Picked under "Add Models" while disabled: open the panel so the user can enable it.
				this.revealConfigView();
			}
			this._models = [];
			return [];
		}

		const region = this.region();
		const showAllModels = this.config.get<boolean>("showAllModels", true);

		let nativeModels: ParsedModelInfo[] = [];
		try {
			this.logDebug(`Listing native Amazon Bedrock models in ${region} (profile=${this.awsProfile() ?? "default"})`);
			nativeModels = await listNativeBedrockModels({
				region,
				awsProfile: this.awsProfile(),
				userAgent: this.userAgent,
				showAllModels,
				assumeLongContextClaudeModels: this.shouldAssumeLongContextClaudeModels(),
				inferenceProfilePreference: this.inferenceProfilePreference(),
				globalState: this.globalState,
				log: (m) => this.logDebug(m),
				requestTimeoutMs: this.requestTimeoutMs(),
			});
			// Apply cached tool support probing results.
			for (const m of nativeModels) {
				const override = this._nativeToolSupport.get(m.id);
				if (typeof override === "boolean") {
					m.capabilities.supportsToolCalling = override;
				}
			}
			if (this.shouldHideMantleModelsFromNative()) {
				nativeModels = nativeModels.filter((m) => !isMantleServedModelId(m.modelId));
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.lastDiscoveryError = `${message} (AWS credentials with bedrock:ListFoundationModels are required)`;
			if (isMissingCredentialsError(error)) {
				// Expected when VS Code starts before the user has signed in (e.g. `aws sso login`):
				// no toast, no error-level log. Refresh after signing in to load the models.
				this.discoveryNeedsSignIn = true;
				this.logAlways(
					`native model discovery skipped: AWS credentials not available yet (profile=${this.awsProfile() ?? "default"}). Sign in, then refresh models. (${message})`
				);
				if (!options.silent) {
					// The user explicitly asked for these models (Add Models), so tell them why there are none.
					vscode.window.showWarningMessage(
						`Amazon Bedrock: not signed in to AWS (profile "${this.awsProfile() ?? "default"}"). Sign in (e.g. \`aws sso login\`), then refresh models from the configuration panel.`
					);
					this.revealConfigView();
				}
				this._models = [];
				return [];
			}
			this.log(
				"error",
				`native model discovery failed (region=${region} profile=${this.awsProfile() ?? "default"}): ${message}`
			);
			this.log(
				"warning",
				"native model discovery requires valid AWS credentials with bedrock:ListFoundationModels. If using SSO, run `aws sso login` and ensure your profile is configured correctly."
			);
			if (!options.silent) {
				vscode.window.showErrorMessage(`Failed to list native Amazon Bedrock models (AWS credentials needed): ${message}`);
			}
		}

		try {
			await this.ensureExternalMetadataLoaded(
				nativeModels.map((m) => m.modelId),
				region
			);
			for (const m of nativeModels) {
				const meta = this._externalMetaByModelId?.get(m.modelId);
				this.applyExternalMetadata(m, meta);
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.log("warning", `External model metadata load/apply failed: ${msg}`);
		}

		// Apply runtime-probed tool support overrides last.
		for (const m of nativeModels) {
			const override = this._nativeToolSupport.get(m.id);
			if (typeof override === "boolean") {
				m.capabilities.supportsToolCalling = override;
			}
		}

		this._models = nativeModels;
		const models = this._models.map((m) => this.toLanguageModelChatInformation(m));
		this.logAlways(`Returning ${models.length} native Amazon Bedrock models to VSCode`);
		if (!options.silent) {
			this.revealConfigView();
		}
		return models;
	}

	/**
	 * VS Code only resolves models non-silently when the user picks this provider under
	 * "Add Models" in the Copilot Chat model management view. For providers declaring a
	 * managementCommand, VS Code no longer runs that command there, so open the
	 * configuration panel ourselves — otherwise picking the provider appears to do nothing.
	 */
	private revealConfigView(): void {
		void vscode.commands.executeCommand("aws-bedrock.revealConfigView");
	}

	private toLanguageModelChatInformation(model: ParsedModelInfo): vscode.LanguageModelChatInformation {
		// VS Code expects maxInputTokens/maxOutputTokens to be coherent.
		// If we have an explicit maxInputTokens (from external metadata), prefer it.
		const explicitMaxInput = typeof model.maxInputTokens === "number" ? Math.floor(model.maxInputTokens) : undefined;
		const maxOutput = Math.max(1, Math.floor(model.maxOutputTokens || 0));
		if (explicitMaxInput && explicitMaxInput > 0) {
			return {
				id: model.id,
				name: `${model.displayName} (Native)`,
				family: "aws-bedrock",
				version: "1.0.0",
				tooltip: "Amazon Bedrock — native Converse API",
				maxInputTokens: explicitMaxInput,
				maxOutputTokens: maxOutput,
				capabilities: {
					toolCalling: model.capabilities.supportsToolCalling,
					imageInput: model.capabilities.supportsVision,
				},
			};
		}

		// Fall back: treat ParsedModelInfo.contextLength as the total context window.
		const context = Math.max(2, Math.floor(model.contextLength || 0));
		const safeMaxOutput = Math.min(maxOutput, context - 1);
		const maxInput = Math.max(1, context - safeMaxOutput);

		return {
			id: model.id,
			name: `${model.displayName} (Native)`,
			family: "aws-bedrock",
			version: "1.0.0",
			tooltip: "Amazon Bedrock — native Converse API",
			maxInputTokens: maxInput,
			maxOutputTokens: safeMaxOutput,
			capabilities: {
				toolCalling: model.capabilities.supportsToolCalling,
				imageInput: model.capabilities.supportsVision,
			},
		};
	}

	/**
	 * Clear any cached models and notify VS Code to refresh.
	 */
	refresh(): void {
		this._models = null;
		this._onDidChangeLanguageModelChatInformation.fire();
	}

	/**
	 * Report a Converse response's text and tool calls to VS Code. If the model
	 * only returned reasoning content (no text, no tool calls — possible if thinking is
	 * ever returned by account/model defaults even though we never request it, since VS
	 * Code's stable chat provider API has no part type to surface it properly), emit a
	 * lightweight placeholder so the turn doesn't look like an empty/stuck response.
	 */
	private reportResponse(
		resp: { text: string; toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }>; reasoning?: string },
		progress: vscode.Progress<vscode.LanguageModelResponsePart>
	): void {
		if (resp.text) {
			progress.report(new vscode.LanguageModelTextPart(resp.text));
		}
		for (const toolUse of resp.toolUses) {
			progress.report(new vscode.LanguageModelToolCallPart(toolUse.id, toolUse.name, toolUse.input));
		}
		if (!resp.text && resp.toolUses.length === 0 && resp.reasoning && this.shouldEmitPlaceholders()) {
			progress.report(new vscode.LanguageModelTextPart("Thinking…"));
		}
	}

	/**
	 * Provide chat response with streaming support
	 */
	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		_token: vscode.CancellationToken
	): Promise<void> {
		const parsed = this._models?.find((m) => m.id === model.id);
		const region = this.region();
		const temperature = options.modelOptions?.temperature as number | undefined;
		const maxTokens = options.modelOptions?.max_tokens as number | undefined;
		const toolsToSend = this.shouldSendTools() ? options.tools : undefined;

		// Tool-call/result pairing is repaired in bedrockNative (repairToolHistory) rather than rejected here.

		this.logDebug(
			`native bedrock request: model=${model.id} modelId=${parsed?.modelId ?? model.id} ` +
				`toolsProvided=${options.tools?.length ?? 0} sendTools=${this.shouldSendTools()} toolsToSend=${toolsToSend?.length ?? 0}`
		);

		try {
			const resp = await converseOnce({
				region,
				awsProfile: this.awsProfile(),
				userAgent: this.userAgent,
				modelId: parsed?.modelId ?? model.id,
				requiresInferenceProfile: parsed?.requiresInferenceProfile,
				inferenceProfilePreference: this.inferenceProfilePreference(),
				inferenceProfileOverrides: this.inferenceProfileOverrides(),
				enablePromptCaching: this.shouldEnablePromptCaching(),
				promptCacheTtl: this.promptCacheTtl(),
				thinking: this.thinkingOptions(),
				messages,
				tools: toolsToSend,
				temperature,
				maxTokens,
				globalState: this.globalState,
				log: (m) => this.logAlways(m),
				requestTimeoutMs: this.requestTimeoutMs(),
			});

			this.reportResponse(resp, progress);

			// If we successfully sent tools, mark tool calling as supported for this model.
			if (toolsToSend && toolsToSend.length > 0) {
				const prev = this._nativeToolSupport.get(model.id);
				if (prev !== true) {
					this._nativeToolSupport.set(model.id, true);
					this._onDidChangeLanguageModelChatInformation.fire();
				}
			}
			return;
		} catch (error) {
			// If the error looks like tool config isn't supported, retry once without tools and cache that.
			const message = error instanceof Error ? error.message : String(error);
			const looksMissingToolResults = /toolresult blocks|expected toolresult/i.test(message);
			if (looksMissingToolResults) {
				this.log("error", `native bedrock request missing tool results for ${model.id}: ${message}`);
				throw error instanceof Error ? error : new Error(message);
			}
			const looksToolRelated = /tool|toolconfig|tool\s*use/i.test(message);
			if (toolsToSend && toolsToSend.length > 0 && looksToolRelated) {
				this.log("warning", `native bedrock toolConfig rejected by model ${model.id}; retrying without tools: ${message}`);
				const prevNative = this._nativeToolSupport.get(model.id);
				this._nativeToolSupport.set(model.id, false);
				if (prevNative !== false) {
					this._onDidChangeLanguageModelChatInformation.fire();
				}
				const resp = await converseOnce({
					region,
					awsProfile: this.awsProfile(),
					userAgent: this.userAgent,
					modelId: parsed?.modelId ?? model.id,
					requiresInferenceProfile: parsed?.requiresInferenceProfile,
					inferenceProfilePreference: this.inferenceProfilePreference(),
					inferenceProfileOverrides: this.inferenceProfileOverrides(),
					enablePromptCaching: this.shouldEnablePromptCaching(),
					promptCacheTtl: this.promptCacheTtl(),
					thinking: this.thinkingOptions(),
					messages,
					tools: undefined,
					temperature,
					maxTokens,
					globalState: this.globalState,
					log: (m) => this.logAlways(m),
					requestTimeoutMs: this.requestTimeoutMs(),
				});
				this.reportResponse(resp, progress);
				return;
			}

			this.log("error", `native bedrock error: ${message}`);
			throw error instanceof Error ? error : new Error(message);
		}
	}

	/**
	 * Provide token count estimation
	 */
	async provideTokenCount(
		_model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatMessage,
		_token: vscode.CancellationToken
	): Promise<number> {
		// Simple estimation: ~4 characters per token
		if (typeof text === "string") {
			return Math.ceil(text.length / 4);
		}

		// Aggregate message content
		let totalLength = 0;
		for (const part of text.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				totalLength += part.value.length;
			} else if (part instanceof vscode.LanguageModelToolCallPart) {
				totalLength += JSON.stringify(part.input).length + part.name.length;
			}
		}

		return Math.ceil(totalLength / 4);
	}
}
