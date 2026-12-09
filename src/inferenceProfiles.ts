/**
 * Choosing which Amazon Bedrock inference profile serves a model.
 *
 * A model is often reachable through more than one system-defined cross-region profile,
 * e.g. `us.anthropic.claude-…` (geographic: requests stay in the US) and
 * `global.anthropic.claude-…` (routed to any commercial region, usually cheaper).
 * Organizations may only permit one of them in IAM, so the choice is user-configurable.
 */

/** Which system-defined profile to prefer when a model is in several. */
export type InferenceProfilePreference = "geographic" | "global";

export type InferenceProfileScope = "geographic" | "global" | "application";

/** The subset of a `ListInferenceProfiles` summary this module reads. */
export type InferenceProfileSummaryLike = {
	inferenceProfileId?: unknown;
	inferenceProfileArn?: unknown;
	type?: unknown;
	status?: unknown;
};

export function normalizeInferenceProfilePreference(value: unknown): InferenceProfilePreference {
	return value === "global" ? "global" : "geographic";
}

/**
 * Classifies a profile. System-defined profile IDs start with their scope, such as `us.`,
 * `eu.`, `apac.` (geographic) or `global.`; application profiles are user-created.
 */
export function inferenceProfileScope(profile: InferenceProfileSummaryLike): InferenceProfileScope {
	if (String(profile.type ?? "").toUpperCase() === "APPLICATION") {
		return "application";
	}
	const id =
		typeof profile.inferenceProfileId === "string"
			? profile.inferenceProfileId
			: typeof profile.inferenceProfileArn === "string"
				? profile.inferenceProfileArn.slice(profile.inferenceProfileArn.lastIndexOf("/") + 1)
				: "";
	return id.toLowerCase().startsWith("global.") ? "global" : "geographic";
}

/**
 * Ranks candidate profiles for one model: ACTIVE first, then the preferred scope, then
 * system-defined over application profiles. Callers keep the first of equal scores.
 */
export function scoreInferenceProfile(
	profile: InferenceProfileSummaryLike,
	preference: InferenceProfilePreference
): number {
	const status = String(profile.status ?? "").toUpperCase();
	const type = String(profile.type ?? "").toUpperCase();
	let score = 0;
	if (status === "ACTIVE") score += 100;
	if (inferenceProfileScope(profile) === preference) score += 20;
	if (type === "SYSTEM_DEFINED") score += 10;
	if (type === "APPLICATION") score += 5;
	return score;
}

/**
 * Looks up a user-configured profile for a model. A key matches the model ID exactly, or as
 * a prefix ending at a `-` or `:` boundary (so `anthropic.claude-sonnet-4-5` covers
 * `anthropic.claude-sonnet-4-5-20250929-v1:0`); the longest matching key wins.
 */
export function findInferenceProfileOverride(overrides: unknown, modelId: string): string | undefined {
	if (!overrides || typeof overrides !== "object") {
		return undefined;
	}
	let bestKey: string | undefined;
	let bestValue: string | undefined;
	for (const [rawKey, rawValue] of Object.entries(overrides as Record<string, unknown>)) {
		const key = rawKey.trim();
		const value = typeof rawValue === "string" ? rawValue.trim() : "";
		if (!key || !value) {
			continue;
		}
		const matches =
			modelId === key || (modelId.startsWith(key) && (modelId[key.length] === "-" || modelId[key.length] === ":"));
		if (matches && (bestKey === undefined || key.length > bestKey.length)) {
			bestKey = key;
			bestValue = value;
		}
	}
	return bestValue;
}
