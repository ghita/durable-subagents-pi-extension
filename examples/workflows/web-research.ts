const MAX_INVESTIGATORS = 3;
const URL_PATTERN = /https?:\/\/[^\s<>"`]+/g;

type WebResearchInput = { question: string; investigators?: number };
type WebResearchResult = {
	question: string;
	investigatorReports: Array<string>;
	sources: Array<string>;
	report: string | null;
};

function sourceUrls(toolResults: unknown): Array<string> {
	if (!Array.isArray(toolResults)) {return [];}

	const urls = toolResults.flatMap((search) => {
		if (search === null || typeof search !== "object" || Array.isArray(search) || !("results" in search) || !Array.isArray(search.results)) {return [];}

		return search.results.flatMap((result: unknown) => {
			if (result === null || typeof result !== "object" || Array.isArray(result) || !("url" in result) || typeof result.url !== "string") {return [];}

			try {
				const url = new URL(result.url);

				return url.protocol === "http:" || url.protocol === "https:" ? [result.url] : [];
			} catch {return [];}
		});
	});

	return [...new Set(urls)];
}

function removeUnsupportedCitations(report: string, allowed: ReadonlySet<string>): string {
	return report.replace(URL_PATTERN, (candidate, offset: number) => {
		let url = candidate.replace(/[.,;:!?]+$/, "");
		const openingParentheses = (url.match(/\(/g) ?? []).length;
		let closingParentheses = (url.match(/\)/g) ?? []).length;

		while (url.endsWith(")") && closingParentheses > openingParentheses && !allowed.has(url)) {
			url = url.slice(0, -1);
			closingParentheses--;
		}

		if (report[offset - 1] === "'" && url.endsWith("'") && !allowed.has(url)) {
			url = url.slice(0, -1);
		}

		const ending = candidate.slice(url.length);
		return allowed.has(url) ? candidate : `[unsupported source omitted]${ending}`;
	});
}

export default defineWorkflow<WebResearchInput, WebResearchResult>({
	name: "web-research",
	description: "Run a bounded blocking web-research fan-out, then synthesize a report with search-backed citations.",
	async run(input, ctx) {
		const question = input?.question;
		const investigators = input?.investigators ?? MAX_INVESTIGATORS;
		if (typeof question !== "string" || question.trim() === "") {throw new Error('Provide JSON arguments like {"question":"...","investigators":2}.');}
		const normalizedQuestion = question.trim();

		if (!Number.isInteger(investigators) || investigators < 1 || investigators > MAX_INVESTIGATORS) {
			throw new Error(`investigators must be an integer from 1 to ${MAX_INVESTIGATORS}.`);
		}

		const investigations = await ctx.parallel(Array.from({ length: investigators }, (_unused, index) => () => ctx.agentWithData(
			`Research this question: ${normalizedQuestion}\n\nUse web_search and follow the search-method skill. Suggested search count is guidance only. Preserve exact URLs returned by web_search in your findings; do not invent URLs or claim that a search found a source you did not receive.`,
			{ presetId: "researcher", label: `investigator ${index + 1}` },
		)));
		const successfulInvestigations = investigations.filter((result) => result !== null);
		const successfulReports = successfulInvestigations.map(({ report }) => report);
		const sources = [...new Set(successfulInvestigations.flatMap(({ data }) => sourceUrls(data)))];

		if (successfulReports.length === 0 || sources.length === 0) {
			return { question: normalizedQuestion, investigatorReports: successfulReports, sources, report: null };
		}

		const synthesis = await ctx.agent(
			`Synthesize a concise, balanced report answering: ${normalizedQuestion}\n\nINVESTIGATOR REPORTS\n${successfulReports.join("\n\n---\n\n")}\n\nAllowed citation URLs, extracted from the investigators' actual web_search tool results (the only URLs you may cite):\n${sources.join("\n")}\n\nCite claims with only these exact URLs. If evidence does not support a claim, qualify or omit it.`,
			{ presetId: "review", label: "research synthesis" },
		);

		return {
			question: normalizedQuestion,
			investigatorReports: successfulReports,
			sources,
			report: synthesis === null ? null : removeUnsupportedCitations(synthesis, new Set(sources)),
		};
	},
});
