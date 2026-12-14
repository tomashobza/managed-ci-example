/**
 * Cloudflare Workflows: internal step types (`step.dynamic()` and `step.runner()`).
 *
 * These steps are only available on the internal step context, and only for accounts with the
 * Managed CI feature flag. Calling them elsewhere throws `step.<type>() is not enabled for this account`.
 *
 * Requires @cloudflare/workers-types (for `WorkerLoaderWorkerCode`, `Rpc`, and the `cloudflare:workers` types).
 */
import type {
	WorkflowBackoff,
	WorkflowDelayDuration,
	WorkflowEvent,
	WorkflowStep,
	WorkflowStepSensitivity,
	WorkflowTimeoutDuration,
} from 'cloudflare:workers';

// ---------------------------------------------------------------------------
// Step config (shared with step.do())
// ---------------------------------------------------------------------------

export type WorkflowStepContext = {
	step: { name: string; count: number };
	attempt: number;
	config: {
		retries: { limit: number; delay?: WorkflowDelayDuration; backoff?: WorkflowBackoff };
		timeout: WorkflowTimeoutDuration;
		sensitive?: WorkflowStepSensitivity;
	};
};

export type WorkflowDelayFunction = (ctx: {
	ctx: WorkflowStepContext;
	error: Error;
}) => WorkflowDelayDuration | Promise<WorkflowDelayDuration>;

export type WorkflowStepConfig = {
	retries?: {
		limit: number;
		delay: WorkflowDelayDuration | WorkflowDelayFunction;
		backoff?: WorkflowBackoff;
	};
	timeout?: WorkflowTimeoutDuration;
	sensitive?: WorkflowStepSensitivity;
	concurrency?: string | [string, ...string[]];
};

// ---------------------------------------------------------------------------
// step.dynamic()
// ---------------------------------------------------------------------------

export type DynamicWorkflowBundle = {
	/** Calls with the same key (per account + workflow) share an isolate. Non-empty. */
	isolationKey: string;
	/** Name of the entrypoint class in the bundle that exposes `run(event, step)`. Non-empty. */
	entrypoint: string;
	/**
	 * Code handed to the Worker Loader. No network unless you set `worker.globalOutbound` to a proxy entrypoint, e.g.
	 * `ctx.exports.MyProxy({ props })`; then every `fetch()` the child makes goes to it.
	 */
	worker: WorkerLoaderWorkerCode;
};

export type DynamicWorkflowRunArgs = {
	event: Readonly<WorkflowEvent<unknown>>;
	/**
	 * Builds the step the child sees from `scoped`, a step whose names are kept apart from every other child's. Leave it
	 * out to hand the child `scoped` as-is. Build on `scoped`, never on your own `step`: children running in parallel
	 * would swap each other's results on replay. `scoped` is disposed when this returns, so keep `scoped.dup()`;
	 * `CustomStep` from `@cloudflare/dynamic-workflows` does that for you.
	 */
	step?: (scoped: InternalWorkflowStep) => Rpc.Stubable | Promise<Rpc.Stubable>;
};

export type DynamicWorkflowResult = unknown;

/** Shape the loaded entrypoint must implement. */
export interface DynamicWorkflowEntrypoint {
	run(event: DynamicWorkflowRunArgs['event'], step: Rpc.Stubable): Promise<DynamicWorkflowResult>;
}

// ---------------------------------------------------------------------------
// step.runner()
// ---------------------------------------------------------------------------

/** Container sizes, smallest to largest: lite 1/16 vCPU, basic 1/4, standard-1 1/2, standard-2 1, standard-3 2, standard-4 4. */
export type InstanceSize = 'lite' | 'basic' | 'standard-1' | 'standard-2' | 'standard-3' | 'standard-4';

/** Images Cloudflare manages, started by name. */
export type ManagedImage = 'cloudflare/debian-trixie' | 'workflows/node' | 'workflows/python';

/** The customer's own image, pushed to their Cloudflare registry under `cf-workflows/` and prepared. */
export type CustomerImage = {
	/** Plain lowercase repository path, e.g. "my-toolchain". No registry, account, or `..`. */
	repository: string;
	/** "sha256:" followed by 64 lowercase hex characters. */
	digest: `sha256:${string}`;
};

/**
 * Container path. Relative paths resolve against `/workspace`, so `dist`, `./dist/` and `/workspace/dist`
 * all become `/workspace/dist`.
 */
export type ContainerPath = string;

/**
 * A step output: a pointer to stored files plus where to restore them. Treat `store`, `version` and `data`
 * as opaque; use `withPath()` to restore somewhere else.
 */
export type Snapshot = {
	store: string;
	version: number;
	path: ContainerPath;
	/** File or folder inside what was saved; absent for all of it. */
	node?: string;
	/** Content hash (64 lowercase hex characters for SHA-256, or 40 for git ids): the same files give the same hash. */
	hash: string;
	/** Epoch ms after which the stored files may be gone (7 days after the save). */
	expiresAt: number;
	data: Record<string, string | number | boolean | null>;
};

export type SnapshotEntry = {
	name: string;
	kind: 'folder' | 'file' | 'symlink';
	hash: string;
};

/** A snapshot returned by `step.runner()`, with durable methods to inspect or narrow it without starting a container. */
export type HydratedSnapshot = Snapshot & {
	dir(path: string): Promise<HydratedSnapshot>;
	file(path: string): Promise<HydratedSnapshot>;
	ls(): Promise<SnapshotEntry[]>;
	/** File bytes (or symlink target), up to 1008 KiB. */
	bytes(): Promise<Uint8Array>;
	text(): Promise<string>;
	json<T = unknown>(): Promise<T>;
	withPath(path: ContainerPath): Promise<HydratedSnapshot>;
	/** Plain snapshot without functions, for `step.do()` results or anything stored with structured clone. */
	toData(): Promise<Snapshot>;
};

/** What callers pass to `step.runner()`. */
export type RunnerOptionsInput = {
	/** Defaults to 'workflows/node'. */
	image?: ManagedImage | CustomerImage;
	/** Defaults to 'standard-1' (1/2 vCPU, 4 GiB). */
	instanceSize?: InstanceSize;
	/** Names must match /^[A-Za-z_][A-Za-z0-9_]*$/. Not for secrets: values can end up in error messages and logs. */
	env?: Record<string, string>;
	/** Shell command. Must not be blank. */
	command: string;
	/** Restored in order; a later input at the same or a parent path replaces earlier ones. */
	inputs?: Snapshot[];
	/** Output name (a JavaScript identifier) -> container path to save after the command. */
	outputs?: Record<string, ContainerPath>;
	/** When true, a non-zero exit does not fail the step: outputs are still saved and `exitCode` is returned. Default false. */
	allowFailure?: boolean;
	/**
	 * A `WorkerEntrypoint` that receives every HTTP(S) request the command makes, e.g. to add credentials. Pass the
	 * called form, `ctx.exports.MyProxy({ props })`. With it, the container has no other network access (no SSH or raw
	 * TCP), and the command gets `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE` and
	 * `GIT_SSL_CAINFO` pointing at the CA that re-signs HTTPS for the proxy (your own `env` values win).
	 */
	globalOutbound?: Fetcher;
	/**
	 * Reuse the stored result of an earlier run with the same options instead of running the command. The key covers
	 * `image`, `command`, `env`, `outputs`, `allowFailure` and each input's `hash` and `path`, plus `key` for what the
	 * options can't show (a tool version, a branch). Not `instanceSize` or `globalOutbound`. Results that didn't fail are
	 * stored (allowed failures too), for 7 days. Default false. `"auto"` counts only the input files the last run used
	 * (recorded by the runner) instead of each input's whole `hash`; it sees nothing outside the inputs, so it has no `key`.
	 */
	cache?: boolean | 'auto' | { key?: string };
};

/** Last 16 KiB of the command's output. For full logs, redirect them to a file and save it as an output. */
export type LogTail = {
	data: string;
	/** True when the stream was longer and its beginning was dropped. */
	truncated: boolean;
};

export type StepResult = {
	/** Every declared output by name; `null` when it didn't exist after an allowed failure. */
	outputs: Record<string, HydratedSnapshot | null>;
	exitCode: number;
	/** stdout and stderr combined, in the order the command wrote them. */
	logs: LogTail;
	/** Set when the result came from the cache and no container ran. */
	cached?: true;
};

// ---------------------------------------------------------------------------
// Internal step context
// ---------------------------------------------------------------------------

export type InternalWorkflowStep = WorkflowStep & {
	dynamic(name: string, bundle: DynamicWorkflowBundle, args: DynamicWorkflowRunArgs): Promise<DynamicWorkflowResult>;

	runner(name: string, options: RunnerOptionsInput): Promise<StepResult>;
	runner(name: string, config: WorkflowStepConfig, options: RunnerOptionsInput): Promise<StepResult>;
};
