/** Share one in-flight drain among concurrent callers instead of queuing repeated work. */
export function createCoalescingDrain(drain: () => Promise<void>): () => Promise<void> {
	let inFlight: Promise<void> | undefined;

	return () => {
		if (inFlight !== undefined) {return inFlight;}

		inFlight = Promise.resolve().then(drain).finally(() => {inFlight = undefined;});

		return inFlight;
	};
}
