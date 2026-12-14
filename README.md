# Cloudflare CI example: `step.runner()` on Workflows

A tiny Node.js project (`src/`, `test/`, `scripts/`) and a CI workflow for it (`ci/`). Each run checks out one commit of a public GitHub repo in a container, installs dependencies (cached), then runs `npm test`, `npm run lint` and `npm run build` in parallel, each in its own container. Copy `ci/` into your own repo to run CI there.

`step.runner()` is a **preview**: it only works on Cloudflare accounts that have it enabled. Ask your Cloudflare contact to enable it, with your account ID.

## Setup

These steps are written so you, or a coding agent, can follow them in order.

### 1. Pick the repo

- **This example:** nothing to change. It runs on `tomashobza/managed-ci-example` by default.
- **Your own repo:** copy `ci/` into its root (git-ignore `ci/node_modules/` and `ci/.wrangler/`), then edit `CHECKS` at the top of `ci/src/index.ts`: one entry per check, name → shell command, run in the repo root. Set `DEFAULT_REPO` to `owner/name`.
  - Each check runs in the `workflows/node` image (Debian with Node.js 24, npm, pnpm and yarn via corepack, Bun, git, build-essential), as root, with internet access. Other tools can be installed in the command (`apt-get update -qq && apt-get install -y -qq <package> && …`), or use your own image (see "`step.runner()` options").
  - `install` runs `npm ci` when there's a `package-lock.json`. For pnpm, use `corepack enable && pnpm install --frozen-lockfile` and keep `node_modules` as the output. Monorepos work as they are: every `package.json` the install reads counts for the cache.

### 2. Deploy

Needs Node.js 20 or newer. In `ci/`:

```sh
npm install
npx wrangler login
npx wrangler whoami   # pick the account with the preview enabled, and put its ID in wrangler.jsonc as account_id
npx tsc               # type-check
npx wrangler deploy
```

### 3. Run CI

```sh
npx wrangler workflows trigger managed-ci '{"repo":"owner/name","ref":"main"}'
```

`ref` can be a branch, a tag, a full commit SHA or `refs/pull/<n>/head`. Leave out the params to run on `DEFAULT_REPO` at its default branch. Runs only start this way for now: starting them from GitHub pushes and pull requests is coming.

Watch it:

```sh
npx wrangler workflows instances describe managed-ci latest
```

When `Status` is `Completed`, the steps are `checkout`, `install`, then one per check. The workflow's output (`commit`, `installCached`, `passed`, `checks`) is in `.output` of `describe … --json`. From the second run on, `installCached` is `true`: `install` came from the cache, without a container. Each check has its `exitCode` and the end of its log. A failing check doesn't fail the workflow (`allowFailure: true`); the output says `passed: false`.

If the run fails at once with `The RPC receiver does not implement the method "runner"`, the account doesn't have the preview yet, or the run started before it took effect (it can take ~10 minutes). Wait and trigger again.

### 4. Clean up

`npx wrangler delete` in `ci/` removes the Worker and its workflow.

### Private repos

The checkout here clones over plain HTTPS, so it only works for public repos. For a private one, give the checkout step a `globalOutbound` proxy that adds a token to requests to `github.com` (see "Credentials with `globalOutbound`"), so the token never enters the container.

## Types

`step.runner()` and `step.dynamic()` aren't in the public Workers types. Their types are in [`ci/src/workflows-internal.ts`](ci/src/workflows-internal.ts) (it needs `@cloudflare/workers-types`, already a dev dependency of `ci/`).

To use them in any workflow, copy that file next to your code, import the step type, and cast the `step` your workflow gets:

```ts
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { InternalWorkflowStep } from './workflows-internal';

export class CI extends WorkflowEntrypoint<Env> {
	async run(event: WorkflowEvent<unknown>, workflowStep: WorkflowStep) {
		const step = workflowStep as InternalWorkflowStep;
		const build = await step.runner('build', { command: 'npm run build', outputs: { dist: 'dist' } });
		// build.outputs.dist is `HydratedSnapshot | null`; it's only null after an allowed failure.
	}
}
```

The cast only changes the types: whether `step.runner()` works at runtime depends on the account having the preview enabled. The file also has the types for options (`RunnerOptionsInput`), results (`StepResult`, `Snapshot`, `HydratedSnapshot`, `SnapshotEntry`, `LogTail`) and `step.dynamic()` (`DynamicWorkflowBundle`, `DynamicWorkflowRunArgs`).

### Your own step for `step.dynamic()` children

`step.dynamic()` gives each child a step of its own, so children running in parallel never see each other's results. To give children your own step methods, extend `CustomStep` from [`ci/src/custom-step.ts`](ci/src/custom-step.ts) (copy it next to `workflows-internal.ts`) and build them on `this.step`:

```ts
import { CustomStep } from './custom-step';

class CIStep extends CustomStep {
	async test(name: string, command: string) {
		return this.step.runner(name, { command });
	}
}

// Leave `step` out to give the child the scoped step as-is.
await step.dynamic('package a', bundle, { event, step: (scoped) => new CIStep(scoped) });
```

`do`, `sleep`, `sleepUntil`, `waitForEvent`, `dynamic` and `runner` still work on the child's step. Build on `this.step`, never on your workflow's own `step`: children running in parallel would swap each other's results on replay. `CustomStep` keeps its own copy of `scoped`, which is disposed when the factory returns; if you write your own `RpcTarget` instead, keep `scoped.dup()`, not `scoped`.

## How it works

`ci/src/index.ts` is the whole CI:

1. **`checkout`** (`step.runner`): a fresh container fetches one commit and saves it as an output, a **snapshot**.
2. **`install`** (`step.runner`, `cache: "auto"`): restores the checkout, runs `npm ci` (when there's a lockfile), and saves `node_modules` as a snapshot. While none of the files npm read change (`package.json`, the lockfile), later runs get it from the cache.
3. **One step per check in `CHECKS`** (`step.runner`, in parallel with `Promise.all`): each gets a fresh container with both snapshots restored and runs its command.

Each step is durable, like `step.do()`: a finished step isn't run again when the Workflow replays, and failing steps are retried.

### `step.runner()` options

| Option | Default | |
| --- | --- | --- |
| `command` | required | Shell script, run with `/bin/sh` in `/workspace` as root. |
| `image` | `'workflows/node'` | Managed image: `'workflows/node'` (Node.js 24, npm, pnpm/yarn via corepack, Bun, git, build-essential, curl, jq), `'workflows/python'` (`workflows/node` + Python 3.13, pip, uv), `'cloudflare/debian-trixie'` (Debian + Node.js 24, no git, curl or CA certificates), or your own image. |
| `instanceSize` | `'standard-1'` | `lite`, `basic`, `standard-1` … `standard-4` (1/2 to 4 vCPU). |
| `env` | `{}` | Environment variables for the command. Not for secrets. |
| `inputs` | `[]` | Snapshots from earlier steps, restored in order before the command. |
| `outputs` | `{}` | `name → path` (file or folder) to save after the command. |
| `allowFailure` | `false` | `true`: a non-zero exit returns `exitCode` instead of failing the step. |
| `globalOutbound` | none | A proxy entrypoint that gets every HTTP(S) request from the container; see below. |
| `cache` | `false` | `true`, `{ key }` or `"auto"`: reuse the result of an earlier run with the same options; see "Caching". |

### Inspecting and narrowing snapshots

Outputs come back with methods to read or narrow them directly in workflow code, without starting a container:

```ts
const dist = build.outputs.dist!;
const entries = await dist.ls(); // [{ name, kind, hash }]
const api = await dist.dir('packages/api'); // narrowed snapshot with its own hash
const pkg = await (await api.file('package.json')).json<{ version: string }>(); // bytes(), text(), json() up to 1008 KiB
const moved = await api.withPath('/workspace/api'); // restore at a different path
await step.runner('test', { inputs: [moved], command: 'npm test', cache: true });
await step.do('remember', async () => await api.toData()); // strip functions before storing in step.do()
```

- Every lookup/read runs as a durable step, so replays still work after the files expire.
- Narrowed snapshots carry their own `hash`, so a cached step given `dist.dir('packages/api')` only misses when that folder changes.
- Calling methods on a snapshot *after* passing it in `inputs` requires `compatibility_date` `2026-01-20` or newer (for `rpc_params_dup_stubs`).

### Caching

With `cache: true`, a step whose options match an earlier run's returns that run's result with `cached: true`, without starting a container. Entries are shared by all instances of the workflow, and last 7 days.

- **What counts:** `image`, `command`, `env`, `outputs`, `allowFailure`, and each input's content (its `hash`) and `path`. Change any of them and the step runs again. `cache: { key: 'v2' }` adds a string of your own, for what the options can't show (a tool version, a branch); change it to force a rerun.
- **What doesn't:** `instanceSize` and `globalOutbound`. A step with a proxy can reuse a result saved without one, so if the proxy changes the result, put that in `key`.
- **Depend on less:** with `cache: true`, a step depends on its whole inputs, so give it only what it reads, or use `cache: "auto"`.
- **Allowed failures are cached too** (an `allowFailure` step's non-zero exit). That's why the checks here aren't cached: rerunning a flaky test should run it again. Failed steps are never cached.

#### `cache: "auto"`

Like `cache: true`, but only the input files the command used count, so changing a file it never reads still hits. That's how `install` here takes the whole checkout and still hits on every commit that doesn't change `package.json` or the lockfile.

- **How:** the command runs under a file tracer. It records every path inside the inputs that the command read, checked, ran or looked for without finding, and every folder it listed. The next lookup checks only those paths, without a container.
- **Outputs count in full.** An output saves every file at its path, so whatever an input holds there counts. Output only what the step makes (`app/dist`, not `app`), or the step hits only when nothing in it changed.
- **What it can't see:** anything outside the inputs, such as the network, the clock or files in the image. For steps that depend on those, use `cache: { key }`.
- **Not cached, just run:** images without glibc (Alpine), and steps whose trace is incomplete or larger than 8 MiB.

### Credentials with `globalOutbound`

To give a step access to something without putting a token in the container, write a `WorkerEntrypoint` and pass it as `globalOutbound`. Every HTTP(S) request the command makes goes to its `fetch()`, which can add a header, rewrite or refuse the request, or forward it as-is with `return fetch(request)`. 
```ts
export class NpmAuth extends WorkerEntrypoint<Env> {
	fetch(request: Request) {
		if (new URL(request.url).host !== 'registry.npmjs.org') return fetch(request);
		const authed = new Request(request);
		authed.headers.set('authorization', `Bearer ${this.env.NPM_TOKEN}`);
		return fetch(authed, { redirect: 'manual' });
	}
}

await step.runner('install', { image, command: 'npm ci', globalOutbound: this.ctx.exports.NpmAuth({ props: {} }) });
```

- Pass the called form, `this.ctx.exports.NpmAuth({ props })`. The bare `this.ctx.exports.NpmAuth` can't be passed (`DataCloneError`). `props` reach the proxy as `this.ctx.props`, so one proxy can serve several steps.
- With a proxy, the container has no other network access: no SSH (use HTTPS git remotes), raw TCP or UDP.
- HTTPS is re-signed by a per-container CA. The command gets `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE` and `GIT_SSL_CAINFO` pointing at it, which covers Node, Bun, curl, Python, pip and git. Your own `env` values for these win.
- Check the hostname before adding a credential: code in the container controls the `Host` header. Use `redirect: 'manual'` so the credential doesn't follow a redirect.
- `step.dynamic()` takes the same thing as `worker.globalOutbound` in its bundle; without it, the child has no network.

For the types of these options and the result, see "Types" above.

## Limitations (preview)

- **Enabled accounts only**; see step 3 for the error you get otherwise.
- **No secrets in `env`.** `env` values show up in step outputs and logs. Use a `globalOutbound` proxy instead.
- **Outputs (snapshots) expire after 7 days**, so don't pause a workflow longer than that between steps: a step whose input has expired fails at once.
- Logs keep only the last 16 KiB of each step's output.
