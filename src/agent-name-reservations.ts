const reservationsByOwner = new WeakMap<object, Map<string, Promise<void>>>();

/** Serialize operations that must coordinate ownership of one managed-agent name. */
export async function withAgentNameReservation<T>(owner: object, name: string, operation: () => Promise<T>): Promise<T> {
	let reservations = reservationsByOwner.get(owner);
	if (reservations === undefined) {
		reservations = new Map();
		reservationsByOwner.set(owner, reservations);
	}
	const previous = reservations.get(name);
	let release!: () => void;
	const current = new Promise<void>((resolve) => { release = resolve; });
	reservations.set(name, current);
	try {
		if (previous !== undefined) await previous;
		return await operation();
	} finally {
		if (reservations.get(name) === current) reservations.delete(name);
		release();
		if (reservations.size === 0) reservationsByOwner.delete(owner);
	}
}
