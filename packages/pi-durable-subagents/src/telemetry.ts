import type { HarnessOptions } from "@earendil-works/pi-durable";

type TelemetryContext = NonNullable<HarnessOptions["telemetry"]>;

type TelemetrySpan = Parameters<Parameters<TelemetryContext["startSpan"]>[1]>[0];

type SpanOptions = Parameters<TelemetryContext["startSpan"]>[0];

type SpanAttributes = NonNullable<SpanOptions["attributes"]>;

export const MAX_PAYLOAD_BYTES = 64 * 1024;

const warnOnce = (() => {
	let warned = false;

	return (message: string) => {
		if (warned) {return;}

		warned = true;

		try { console.warn(`[pi-durable-subagents] ${message}`); } catch { /* optional diagnostics */ }
	};
})();

export interface CappedContent {
	value: string;
	truncated: boolean;
	originalSizeBytes: number;
}

export function capContent(value: string, maxBytes = MAX_PAYLOAD_BYTES): CappedContent {
	const bytes = Buffer.from(value, "utf8");

	if (bytes.byteLength <= maxBytes) {return { value, truncated: false, originalSizeBytes: bytes.byteLength };}

	let end = maxBytes;

	while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) {end--;}

	return { value: bytes.subarray(0, end).toString("utf8"), truncated: true, originalSizeBytes: bytes.byteLength };
}

export function cappedContentAttributes(key: string, value: string): SpanAttributes {
	const capped = capContent(value);

	const attributes: SpanAttributes = { [key]: capped.value, [`${key}.truncated`]: capped.truncated };
	if (capped.truncated) {attributes[`${key}.original_size_bytes`] = capped.originalSizeBytes;}
	return attributes;
}

/** Instrumentation is fail-open: a broken host telemetry adapter never changes agent behavior. */
export async function inTelemetrySpan<T>(
	context: TelemetryContext | undefined,
	options: SpanOptions,
	work: (span: TelemetrySpan | undefined) => T | Promise<T>,
): Promise<T> {
	if (context === undefined) {return work(undefined);}

	let callbackStarted = false;
	let result: T | undefined;
	let resultReady = false;
	let workFailure: unknown;
	let workFailed = false;

	try {
		return await context.startSpan(options, async (span) => {
			callbackStarted = true;

			try { result = await work(span); resultReady = true;

 return result; }
			catch (error) { workFailed = true; workFailure = error; throw error; }
		});
	} catch {
		if (workFailed) {throw workFailure;}

		if (callbackStarted && resultReady) {
			// SAFETY: callbackStarted and resultReady are set only after work returns T.
			return result as T;
		}

		warnOnce("Telemetry instrumentation failed; managed-agent work continues.");

		return work(undefined);
	}
}

export function safeAddEvent(span: TelemetrySpan | undefined, name: string, attributes?: SpanAttributes): void {
	if (span === undefined) {return;}

	try { span.addEvent(name, attributes); } catch { warnOnce("Telemetry instrumentation failed; managed-agent work continues."); }
}

export function extractTelemetryContext(context: TelemetryContext | undefined, carrier: Record<string, string> | undefined): TelemetryContext | undefined {
	if (context?.propagation === undefined) {return undefined;}

	try { return context.propagation.extract(carrier); } catch { return context; }
}

export function injectTelemetryContext(span: TelemetrySpan | undefined): Record<string, string> | undefined {
	if (span?.propagation === undefined) {return undefined;}

	try { return span.propagation.inject(span); } catch { return undefined; }
}
