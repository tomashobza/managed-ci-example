import { RpcTarget } from 'cloudflare:workers';
import type { InternalWorkflowStep } from './workflows-internal';

const FORWARDED = ['do', 'sleep', 'sleepUntil', 'waitForEvent', 'dynamic', 'runner'] as const;

export interface CustomStep extends Pick<InternalWorkflowStep, (typeof FORWARDED)[number]> {}

/** Base class for a platform's own step on `step.dynamic()`: extend it and build your methods on `this.step`. */
export class CustomStep extends RpcTarget {
	protected readonly step: InternalWorkflowStep;
	#copy: Disposable | undefined;

	// note: RPC disposes the scoped step when the factory returns; only stubs have dup().
	constructor(step: InternalWorkflowStep) {
		super();
		const stub = step as InternalWorkflowStep & Partial<{ dup(): InternalWorkflowStep & Disposable }>;
		const copy = typeof stub.dup === 'function' ? stub.dup() : undefined;
		this.#copy = copy;
		this.step = copy ?? step;
	}

	/** Overrides must call `super[Symbol.dispose]()`. */
	[Symbol.dispose](): void {
		this.#copy?.[Symbol.dispose]();
	}
}

// note: RPC only exposes prototype methods, not instance fields.
for (const method of FORWARDED) {
	Object.defineProperty(CustomStep.prototype, method, {
		configurable: true,
		writable: true,
		value(this: CustomStep, ...args: unknown[]) {
			return Reflect.apply(this.step[method], this.step, args);
		},
	});
}
