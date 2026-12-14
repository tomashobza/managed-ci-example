import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

import type { InternalWorkflowStep } from './workflows-internal';

type Env = Record<string, never>;

/** What a run gets: `wrangler workflows trigger <workflow> '{"repo":"owner/name","ref":"main"}'`. */
type Params = { repo?: string; ref?: string };

/** The repo CI runs on when a run doesn't name one. */
const DEFAULT_REPO = 'tomashobza/managed-ci-example';

/** What CI runs, in parallel: name -> command, run in the repo's root. Edit to match your repo. */
const CHECKS: Record<string, string> = {
	test: 'npm test',
	lint: 'npm run lint',
	build: 'npm run build',
};

/** Managed image with Node.js 24, npm, pnpm/yarn (corepack), Bun and git. */
const image = 'workflows/node';

/** Checks out one commit of a public GitHub repo, installs dependencies (cached), then runs the checks in parallel. */
export class CI extends WorkflowEntrypoint<Env> {
	async run(event: WorkflowEvent<Params>, workflowStep: WorkflowStep) {
		// note: step.runner() is only in the internal types, and only works on accounts with the CI preview enabled.
		const step = workflowStep as InternalWorkflowStep;
		const repo = event.payload?.repo ?? DEFAULT_REPO;
		const ref = event.payload?.ref ?? 'HEAD';
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`repo must be "owner/name", got ${repo}`);

		// note: .git differs on every fetch, so drop it, or every cache key that hashes the checkout would change.
		const checkout = await step.runner('checkout', {
			image,
			env: { REMOTE: `https://github.com/${repo}`, REF: ref },
			command: [
				'git init -q repo && cd repo',
				'git fetch -q --depth 1 "$REMOTE" "$REF"',
				'git checkout -q FETCH_HEAD && git rev-parse HEAD',
				'rm -rf .git',
			].join(' && '),
			outputs: { repo: 'repo' },
		});

		const repoSnapshot = checkout.outputs.repo;
		if (repoSnapshot === null) throw new Error('checkout saved no repo');

		// cache "auto": only the files npm read count (package.json, the lockfile), so later runs reuse node_modules
		// without a container until one of those changes.
		const npm = { NPM_CONFIG_UPDATE_NOTIFIER: 'false' };
		const install = await step.runner('install', {
			image,
			inputs: [repoSnapshot],
			env: npm,
			// note: npm ci with no dependencies (like this example) creates no node_modules, so make sure there is one to save.
			command: 'cd repo && if [ -f package-lock.json ]; then npm ci; fi && mkdir -p node_modules',
			outputs: { modules: 'repo/node_modules' },
			cache: 'auto',
		});

		const modules = install.outputs.modules;
		if (modules === null) throw new Error('install saved no node_modules');

		// allowFailure: a failing check reports its exit code instead of failing (and retrying) the step.
		const names = Object.keys(CHECKS);
		const results = await Promise.all(
			names.map((name) =>
				step.runner(name, {
					image,
					inputs: [repoSnapshot, modules],
					env: npm,
					command: `cd repo && ${CHECKS[name]}`,
					allowFailure: true,
				}),
			),
		);

		const checks = Object.fromEntries(
			names.map((check, i) => [
				check,
				{ passed: results[i].exitCode === 0, exitCode: results[i].exitCode, log: results[i].logs.data },
			]),
		);
		return {
			repo,
			ref,
			commit: checkout.logs.data.trim().split('\n').at(-1),
			installCached: install.cached === true,
			passed: results.every((r) => r.exitCode === 0),
			checks,
		};
	}
}

export default {
	fetch: () => new Response('This Worker runs CI when its workflow is triggered; it has no HTTP API.'),
};
