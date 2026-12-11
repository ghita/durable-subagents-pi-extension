import { describe, expect, it } from "vitest";
import { deliverPendingReports } from '../src/report-delivery.ts';
import type { ManagedReport } from '../src/report-delivery.ts';

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((settle) => { resolve = settle; });

	return { promise, resolve };
}

describe("pending managed-agent report delivery", () => {
	it("rechecks a stale report snapshot after an earlier delivery blocks", async () => {
		const first: ManagedReport = { id: "first", agentName: "first-agent", text: "first" };
		const later: ManagedReport = { id: "later", agentName: "workflow-agent", text: "later" };
		let pending = [first, later];
		const firstSendStarted = deferred();
		const allowFirstDelivery = deferred();
		const delivered: Array<string> = [];

		const drain = deliverPendingReports(
			async () => [...pending],
			async (report) => {
				delivered.push(report.id);

				if (report.id === first.id) {
					firstSendStarted.resolve();
					await allowFirstDelivery.promise;
				}
			},
		);

		await firstSendStarted.promise;
		// A workflow consumes and acknowledges the later report while the stale snapshot is waiting on the first.
		pending = [first];
		allowFirstDelivery.resolve();
		await drain;

		expect(delivered).toEqual([first.id]);
	});
});
