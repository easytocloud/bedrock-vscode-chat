import { test } from "node:test";
import assert from "node:assert/strict";
import {
	findInferenceProfileOverride,
	inferenceProfileScope,
	normalizeInferenceProfilePreference,
	scoreInferenceProfile,
} from "../src/inferenceProfiles";

const us = { inferenceProfileId: "us.anthropic.claude-sonnet-5-5", type: "SYSTEM_DEFINED", status: "ACTIVE" };
const global = { inferenceProfileId: "global.anthropic.claude-sonnet-5-5", type: "SYSTEM_DEFINED", status: "ACTIVE" };
const app = {
	inferenceProfileArn: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123",
	type: "APPLICATION",
	status: "ACTIVE",
};

test("inferenceProfileScope classifies by ID prefix and type", () => {
	assert.equal(inferenceProfileScope(us), "geographic");
	assert.equal(inferenceProfileScope({ ...us, inferenceProfileId: "eu.x" }), "geographic");
	assert.equal(inferenceProfileScope(global), "global");
	assert.equal(
		inferenceProfileScope({ inferenceProfileArn: "arn:aws:bedrock:us-east-1:1:inference-profile/global.x", type: "SYSTEM_DEFINED" }),
		"global"
	);
	assert.equal(inferenceProfileScope(app), "application");
});

test("scoreInferenceProfile prefers the configured scope", () => {
	assert.ok(scoreInferenceProfile(us, "geographic") > scoreInferenceProfile(global, "geographic"));
	assert.ok(scoreInferenceProfile(global, "global") > scoreInferenceProfile(us, "global"));
});

test("scoreInferenceProfile still ranks ACTIVE and system-defined first", () => {
	assert.ok(scoreInferenceProfile(us, "global") > scoreInferenceProfile({ ...global, status: "INACTIVE" }, "global"));
	assert.ok(scoreInferenceProfile(us, "global") > scoreInferenceProfile(app, "global"));
});

test("normalizeInferenceProfilePreference defaults to geographic", () => {
	assert.equal(normalizeInferenceProfilePreference("global"), "global");
	assert.equal(normalizeInferenceProfilePreference("geographic"), "geographic");
	assert.equal(normalizeInferenceProfilePreference(undefined), "geographic");
	assert.equal(normalizeInferenceProfilePreference("bogus"), "geographic");
});

test("findInferenceProfileOverride matches exactly or by version-suffix prefix", () => {
	const overrides = {
		"anthropic.claude-sonnet-5-5": "global.anthropic.claude-sonnet-5-5",
		"anthropic.claude-sonnet-4-5": "global.anthropic.claude-sonnet-4-5-20250929-v1:0",
		"anthropic.claude-sonnet-4-5-20250929-v1:0": "arn:aws:bedrock:us-east-1:1:application-inference-profile/x",
	};
	assert.equal(findInferenceProfileOverride(overrides, "anthropic.claude-sonnet-5-5"), "global.anthropic.claude-sonnet-5-5");
	assert.equal(
		findInferenceProfileOverride(overrides, "anthropic.claude-sonnet-4-5-20250929-v1:0"),
		"arn:aws:bedrock:us-east-1:1:application-inference-profile/x",
		"the longest matching key wins"
	);
	assert.equal(
		findInferenceProfileOverride(overrides, "anthropic.claude-sonnet-4-5-20260101-v1:0"),
		"global.anthropic.claude-sonnet-4-5-20250929-v1:0"
	);
});

test("findInferenceProfileOverride requires a boundary and ignores junk", () => {
	assert.equal(findInferenceProfileOverride({ "anthropic.claude-sonnet-5": "x" }, "anthropic.claude-sonnet-50"), undefined);
	assert.equal(findInferenceProfileOverride({ "anthropic.claude-sonnet-5-5": "  " }, "anthropic.claude-sonnet-5-5"), undefined);
	assert.equal(findInferenceProfileOverride({ "anthropic.claude-sonnet-5-5": 42 }, "anthropic.claude-sonnet-5-5"), undefined);
	assert.equal(findInferenceProfileOverride(undefined, "anthropic.claude-sonnet-5-5"), undefined);
	assert.equal(findInferenceProfileOverride([], "anthropic.claude-sonnet-5-5"), undefined);
});
