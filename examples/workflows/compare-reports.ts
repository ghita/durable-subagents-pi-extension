export default defineWorkflow<{
	question: string;
}, {
	leftReport: string | null;
	rightReport: string | null;
	comparison: string | null;
}>({
	name: "compare-reports",
	description: "Ask two preset-backed agents the same question and have a third compare their reports.",
	async run(input, ctx) {
		const question = input?.question?.trim();

		if (!question) {
			throw new Error('Provide JSON arguments like {"question":"..."}.');
		}

		const [leftReport, rightReport] = await ctx.parallel([
			() => ctx.agent(question, { presetId: "review", label: "left reviewer" }),
			() => ctx.agent(question, { presetId: "scout", label: "right reviewer" }),
		]);

		if (leftReport === null || rightReport === null) {
			return { leftReport, rightReport, comparison: null };
		}

		const comparison = await ctx.agent(
			`Compare these two reports for this question: ${question}\n\nLEFT REPORT\n${leftReport}\n\nRIGHT REPORT\n${rightReport}`,
			{ presetId: "review", label: "report comparison" },
		);

		return { leftReport, rightReport, comparison };
	},
});
