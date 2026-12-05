import { describe, expect, it, vi } from "vitest";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { DeferredHandle, Model } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createPiModelBridge } from "../src/model-bridge.ts";
import { deliverPiReport, hasPiReportEntry, SUBAGENT_REPORT_TYPE } from '../src/report-delivery.ts';
import type { ManagedReport, PiReportMessage, ReportEntryLike } from '../src/report-delivery.ts';

function makeTransport() {
	const entries: Array<ReportEntryLike> = [];
	const sent: Array<PiReportMessage> = [];

	const transport = {
		getEntries: () => [...entries],
		sendMessage: vi.fn((message: PiReportMessage) => {
			sent.push(message);
			entries.push({ type: "custom_message", customType: message.customType, details: message.details });
		}),
		waitForRecorded: async (id: string) => hasPiReportEntry(entries, id),
	};

	return { entries, sent, transport };
}

const model = {
	id: "test-model",
	provider: "test-provider",
	api: "openai-responses",
	baseUrl: "https://example.invalid",
	name: "Test model",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: false,
	contextWindow: 16_000,
	maxTokens: 1000,
} satisfies Model<"openai-responses">;

describe("Phase A model bridge", () => {
	it("forwards model lookup and streaming to Pi's registry without owning credentials", async () => {
		const requestContext = { messages: [] };
		const requestOptions = { signal: new AbortController().signal };

		const faux = fauxProvider({ provider: "test-provider", tokensPerSecond: 100_000, models: [{ id: model.id }] });
		faux.setResponses([fauxAssistantMessage("bridge works")]);
		const providerModels = createModels();
		providerModels.setProvider(faux.provider);
		const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
		const registry = new ModelRegistry(runtime);
		registry.registerProvider(faux.provider);
		const find = vi.spyOn(registry, "find").mockReturnValue(model);
		const streamSimple = vi.spyOn(registry, "streamSimple");
		streamSimple.mockImplementation((selectedModel, context, options) =>
			providerModels.streamSimple(selectedModel, context, options));

		const bridge = createPiModelBridge(registry);

		expect(bridge.getModel("test-provider", model.id)).toBe(model);
		await expect(bridge.completeSimple(model, requestContext, requestOptions)).resolves.toMatchObject({
			role: "assistant",
			provider: "test-provider",
			model: model.id,
			content: [{ type: "text", text: "bridge works" }],
			stopReason: "stop",
		});
		expect(find).toHaveBeenCalledWith("test-provider", model.id);
		expect(streamSimple).toHaveBeenCalledWith(model, requestContext, requestOptions);
	});

	it("fails explicitly rather than inventing a deferred-response credential path", async () => {
		const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
		const registry = new ModelRegistry(runtime);

		const bridge = createPiModelBridge(registry);

		const handle: DeferredHandle = {
			provider: model.provider,
			modelId: model.id,
			api: model.api,
			id: "deferred-test",
		};

		await expect(bridge.fetchDeferred(model, handle)).rejects.toThrow(/public ModelRegistry/);
	});
});

describe("Phase A Pi report delivery spike", () => {
	const report: ManagedReport = {
		id: "subagent-report:task-42",
		agentName: "researcher",
		text: "Findings are ready.",
	};

	it("steers a custom report into the main turn and starts a turn when idle", async () => {
		const { sent, transport } = makeTransport();
		const acknowledge = vi.fn(async () => {});

		await expect(deliverPiReport(report, transport, acknowledge)).resolves.toEqual({ deliveredNow: true, acknowledged: true });
		expect(transport.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: SUBAGENT_REPORT_TYPE,
				content: expect.stringContaining("Subagent researcher report"),
				details: { reportId: report.id, agentName: report.agentName },
			}),
			{ triggerTurn: true, deliverAs: "steer" },
		);
		expect(sent).toHaveLength(1);
		expect(acknowledge).toHaveBeenCalledExactlyOnceWith(report.id);
	});

	it("recovers after Pi persisted the report but Durable had not acknowledged it", async () => {
		const { sent, transport } = makeTransport();
		let acknowledged = 0;

		await expect(
			deliverPiReport(report, transport, async () => {
				throw new Error("simulated process loss before the durable acknowledgment");
			}),
		).rejects.toThrow(/simulated process loss/);
		expect(sent).toHaveLength(1);

		const recovered = await deliverPiReport(report, transport, async (id) => {
			expect(id).toBe(report.id);
			acknowledged += 1;
		});

		expect(recovered).toEqual({ deliveredNow: false, acknowledged: true });
		expect(sent).toHaveLength(1);
		expect(acknowledged).toBe(1);
	});

	it("does not count a queued steering report until Pi records it in the transcript", async () => {
		const entries: Array<ReportEntryLike> = [];
		const sendMessage = vi.fn();
		let release!: (recorded: boolean) => void;

		const transport = {
			getEntries: () => [...entries],
			sendMessage,
			waitForRecorded: () => new Promise<boolean>((resolve) => { release = resolve; }),
		};

		const acknowledge = vi.fn(async () => {});
		const delivery = deliverPiReport(report, transport, acknowledge);
		await Promise.resolve();
		await Promise.resolve();
		expect(sendMessage).toHaveBeenCalledOnce();
		expect(acknowledge).not.toHaveBeenCalled();

		entries.push({
			type: "custom_message",
			customType: SUBAGENT_REPORT_TYPE,
			details: { reportId: report.id, agentName: report.agentName },
		});
		release(true);
		await expect(delivery).resolves.toEqual({ deliveredNow: true, acknowledged: true });
		expect(acknowledge).toHaveBeenCalledExactlyOnceWith(report.id);
	});

	it("leaves a report pending if shutdown interrupts the queued Pi message", async () => {
		const { transport } = makeTransport();
		transport.waitForRecorded = async () => false;
		const acknowledge = vi.fn(async () => {});

		await expect(deliverPiReport(report, transport, acknowledge)).resolves.toEqual({
			deliveredNow: true,
			acknowledged: false,
		});
		expect(acknowledge).not.toHaveBeenCalled();
	});
});
