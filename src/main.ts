// oxlint-disable max-statements
// oxlint-disable import/prefer-default-export
import * as core from "@actions/core";
import * as github from "@actions/github";
import { readFile } from "fs/promises";

import { findReleaseAtCommit, loadLiveTags, loadResolvedReleaseState, validateResolvedRelease } from "./release-preflight";
import type { ReleasePreflightClient, ReleaseState, ReleaseValidation } from "./release-preflight";
import {
	formatPreid,
	formatReleaseTags,
	getCommitCountSinceFileChange,
	getCommitCountSinceMergeBase,
	isLatestStableMajor,
	listTagNames,
	parsePreidBranches,
	resolvePreid,
	resolveTag,
	resolveVersionConflict,
	sanitizeBranchName,
	stripPreid,
	validateGitTag,
	validatePrereleaseSuffix,
} from "./utils";
import type { VersionConflictMode } from "./utils";
import { isVersionOnlyBump } from "./version-only-bump";

const BRANCH_REF_PREFIX = "refs/heads/";
const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

interface PreflightContext {
	branch: string;
	expectedSha: string;
	client: ReleasePreflightClient;
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "Unknown error");
}

function getPreflightContext(token: string): PreflightContext {
	if (!token) {
		throw new Error("github-token is required when release-preflight is enabled");
	}

	const { ref, sha, repo } = github.context;
	if (!ref.startsWith(BRANCH_REF_PREFIX)) {
		throw new Error(`GitHub context ref '${ref}' must name a branch`);
	}
	const branch = ref.slice(BRANCH_REF_PREFIX.length);
	try {
		validateGitTag(branch);
	} catch {
		throw new Error(`GitHub context ref '${ref}' is not a canonical branch ref`);
	}
	if (!COMMIT_SHA.test(sha)) {
		throw new Error("GitHub context SHA must be a canonical commit SHA");
	}

	const octokit = github.getOctokit(token);
	const client: ReleasePreflightClient = {
		getRef: async gitRef => (await octokit.rest.git.getRef({ ...repo, ref: gitRef })).data,
		listTagPages: () => octokit.paginate.iterator(octokit.rest.git.listMatchingRefs, { ...repo, ref: "tags/" }),
		getGitObject: async tagSha => (await octokit.rest.git.getTag({ ...repo, tag_sha: tagSha })).data,
		listReleasePages: () => octokit.paginate.iterator(octokit.rest.repos.listReleases, { ...repo }),
		compareCommits: async (base, head) =>
			(await octokit.rest.repos.compareCommitsWithBasehead({ ...repo, basehead: `${base}...${head}`, per_page: 1 })).data,
	};

	return { branch, expectedSha: sha, client };
}

async function getExistingTags(isPreRel: boolean, preflight: PreflightContext | null): Promise<string[]> {
	if (isPreRel) {
		return [];
	}
	return preflight === null ? listTagNames() : loadLiveTags(preflight.client);
}

function getBranchSlug(preidTemplate: string, branch: string): string {
	return preidTemplate.includes("{branch}") ? sanitizeBranchName(branch) : "";
}

function getFormattedPreid(preidTemplate: string, resolvedPreid: string | null, branchSlug: string): string | null {
	return resolvedPreid === null ? null : formatPreid(preidTemplate, resolvedPreid, branchSlug);
}

function getPreidCounter(isPreRel: boolean, counterBaseRef: string, packageJsonPath: string): number {
	if (!isPreRel) {
		return 0;
	}
	return counterBaseRef ? getCommitCountSinceMergeBase(counterBaseRef) : getCommitCountSinceFileChange(packageJsonPath, undefined, '"version":');
}

function validateStableBranchMajor(branch: string, resolvedMajor: string): void {
	const branchMajor = /^v(?<major>\d+)$/.exec(branch)?.groups?.major;
	if (branchMajor === undefined) {
		return;
	}

	const normalizedBranchMajor = branchMajor.replace(/^0+(?=\d)/, "");
	const normalizedResolvedMajor = resolvedMajor.replace(/^0+(?=\d)/, "");
	if (normalizedBranchMajor !== normalizedResolvedMajor) {
		throw new Error(`Stable branch '${branch}' must match resolved version major '${resolvedMajor}'`);
	}
}

// oxlint-disable-next-line complexity -- The public action contract resolves its inputs in one ordered workflow.
export async function run(): Promise<void> {
	const releasePreflight = core.getBooleanInput("release-preflight");
	let preflight: PreflightContext | null = null;
	if (releasePreflight) {
		try {
			preflight = getPreflightContext(core.getInput("github-token"));
		} catch (error) {
			core.setFailed(getErrorMessage(error));
			return;
		}
	}
	const branch = preflight?.branch ?? github.context.ref.replace(BRANCH_REF_PREFIX, "");

	let version = core.getInput("version");
	const packageJsonDir = core.getInput("package-json-dir").replace(/^\/+|\/+$/g, "");
	const packageJsonPath = packageJsonDir ? `${packageJsonDir}/package.json` : "package.json";
	if (
		releasePreflight &&
		!version &&
		isVersionOnlyBump({
			eventName: github.context.eventName,
			ref: github.context.ref,
			defaultBranch: github.context.payload?.repository?.default_branch ?? "",
			before: github.context.payload?.before ?? "",
			sha: github.context.sha,
			packageJsonPath,
		})
	) {
		core.notice("Skipping publication: this push only advances the next minor version.");
		core.setOutput("skip-publish", true);
		return;
	}
	const defaultPreid = core.getInput("preid") || "dev";
	const preidDelimiter = core.getInput("preid-num-delimiter") || ".";
	const preidTemplate = core.getInput("preid-template") || "{preid}";
	const counterBaseRef = core.getInput("counter-base-ref");
	const preidBranchesInput = core.getInput("preid-branches");
	const stableBranchesInput = core.getInput("stable-branches");
	const forcePreid = core.getBooleanInput("force-preid");
	const forceStable = core.getBooleanInput("force-stable");
	const onVersionConflict = (core.getInput("on-version-conflict") || "ignore") as VersionConflictMode;
	const tagTmpl = core.getInput("tag-tmpl") || "v{major}";

	if (!version) {
		const repoPkgJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
		({ version } = repoPkgJson);
	}
	let baseVersion = stripPreid(version);
	let fileVersion = baseVersion;

	const preidBranches = parsePreidBranches(
		preidBranchesInput ? preidBranchesInput.split(",") : ["main:rc", "master:rc", "develop:dev", "vnext:next"],
	);
	const stableBranches = stableBranchesInput ? stableBranchesInput.split(",") : ["^v\\d+$", "^\\d+\\.x$"];

	let versionSuffix: string | undefined;
	const versionSegments = baseVersion.split(".");
	const [major = "", minor = "", initialPatch = ""] = versionSegments;
	let patch = initialPatch;

	const resolvedPreid = resolvePreid({ branch, preidBranches, stableBranches, defaultPreid, forcePreid, forceStable });
	const isPreRel = resolvedPreid !== null;
	const branchSlug = getBranchSlug(preidTemplate, branch);
	const formattedPreid = getFormattedPreid(preidTemplate, resolvedPreid, branchSlug);
	let existingTags: string[];
	let candidateState: ReleaseState | null = null;
	try {
		if (preflight !== null && !isPreRel) {
			validateStableBranchMajor(branch, major);
		}
		existingTags = await getExistingTags(isPreRel, preflight);
		if (preflight !== null && !isPreRel && versionSegments.length === 3) {
			const recovery = await findReleaseAtCommit(
				{ branch, expectedSha: preflight.expectedSha, version: baseVersion, tagTmpl },
				existingTags,
				preflight.client,
			);
			if (recovery !== null) {
				candidateState = recovery.state;
				baseVersion = recovery.version;
				fileVersion = recovery.version;
				[, , patch] = recovery.version.split(".");
			}
		}
	} catch (error) {
		core.setFailed(getErrorMessage(error));
		return;
	}
	const commitCount = getPreidCounter(isPreRel, counterBaseRef, packageJsonPath);
	core.info(
		`forcePreid: ${forcePreid}, Branch: ${branch}, contextRef: ${github.context.ref}, version: ${version}, commitCount: ${commitCount}, preidBranches: ${JSON.stringify(preidBranches)}, stableBranches: ${JSON.stringify(stableBranches)}`,
	);

	if (isPreRel) {
		core.debug("Use preid for branch");
		const prereleaseSuffix = `${formattedPreid}${preidDelimiter}${commitCount}`;
		validatePrereleaseSuffix(prereleaseSuffix);
		versionSuffix = prereleaseSuffix;

		if (versionSegments.length === 3) {
			fileVersion = `${baseVersion}.${commitCount}`;
		}
	} else if (versionSegments.length === 3 && candidateState === null) {
		try {
			const result = resolveVersionConflict({
				major,
				minor,
				patch,
				tagTmpl,
				mode: onVersionConflict,
				existingTags,
			});
			const { baseVersion: bumpedVersion, bumped } = result;
			if (bumped) {
				core.notice(`Version tag conflict for ${baseVersion}. Auto-bumped patch → ${bumpedVersion}`);
				baseVersion = bumpedVersion;
				fileVersion = bumpedVersion;
				patch = String(result.patch);
			}
		} catch (error) {
			core.setFailed(getErrorMessage(error));
			return;
		}
	}

	const buildVersion = versionSuffix ? `${baseVersion}-${versionSuffix}` : baseVersion;
	const preidOutput = formattedPreid ?? "";

	const isLatest = isPreRel ? false : isLatestStableMajor(major, existingTags, tagTmpl);
	const tag = resolveTag({ resolvedPreid: formattedPreid, currentMajor: major, isLatest });
	let releaseValidation: ReleaseValidation | null = null;
	if (preflight !== null) {
		try {
			const { exactTag } = formatReleaseTags(buildVersion, tagTmpl);
			// Counters from counter-base-ref can drop when the base ref advances, so those previews must be the branch head.
			const prereleaseSha = isPreRel && !counterBaseRef ? preflight.expectedSha : undefined;
			const releaseState =
				candidateState?.exactTag === exactTag
					? candidateState
					: await loadResolvedReleaseState({ branch, exactTag, prereleaseSha }, preflight.client);
			const isFirstAttempt = process.env.GITHUB_RUN_ATTEMPT === "1";
			releaseValidation = validateResolvedRelease(
				{ expectedSha: preflight.expectedSha, version: buildVersion, tagTmpl, isFirstAttempt },
				releaseState,
			);
		} catch (error) {
			core.setFailed(getErrorMessage(error));
			return;
		}
	}

	core.notice(`Version: ${buildVersion}, fileVersion: ${fileVersion}, tag: ${tag}`);
	core.setOutput("skip-publish", false);
	core.setOutput("version", buildVersion);
	core.setOutput("baseVersion", baseVersion);
	core.setOutput("fileVersion", fileVersion); // 4-part numeric version e.g. '1.0.0.5' on pre-release, '1.0.0' on stable
	core.setOutput("majorVersion", major);
	core.setOutput("minorVersion", minor);
	core.setOutput("patchVersion", patch);
	core.setOutput("preid", preidOutput);
	core.setOutput("preidCounter", isPreRel ? commitCount : "");
	core.setOutput("branchSlug", branchSlug);
	core.setOutput("isPrerelease", isPreRel);
	core.setOutput("isLatest", isLatest);
	core.setOutput("tag", tag);
	if (releaseValidation !== null) {
		core.setOutput("exactTag", releaseValidation.exactTag);
		core.setOutput("floatingTag", releaseValidation.floatingTag);
	}
}
