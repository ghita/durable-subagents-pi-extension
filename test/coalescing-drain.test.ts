import { describe, expect, it, vi } from "vitest";
import { createCoalescingDrain } from "../src/coalescing-drain.ts";

describe("coalescing drain", () => {
	it("shares an in-flight scan and permits retries after completion or failure", async () => {
		let releaseFirst: (() => void) | undefined;

		const scan = vi.fn()
			.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve; }))
			.mockRejectedValueOnce(new Error("temporary scan failure"))
			.mockResolvedValue(undefined);

		const drain = createCoalescingDrain(scan);

		const first = drain();
		const overlapping = Array.from({ length: 20 }, () => drain());

		expect(overlapping.every((promise) => promise === first)).toBe(true);
		await Promise.resolve();
		expect(scan).toHaveBeenCalledOnce();

		releaseFirst?.();
		await first;

		await expect(drain()).rejects.toThrow("temporary scan failure");
		await drain();
		expect(scan).toHaveBeenCalledTimes(3);
	});
});
