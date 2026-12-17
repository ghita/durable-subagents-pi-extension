const MAX_INVESTIGATORS = 3;
const SOURCE_LIST_MARKER = "SEARCH_SOURCES_JSON:";
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/g;

type WebResearchInput = { question: string; investigators?: number };
type WebResearchResult = {
	question: string;
	investigatorReports: Array<string>;
	sources: Array<string>;
	report: string | null;
};

function sourceUrls(report: string): Array<string> {
	const line = report.split(/\r?\n/).find((candidate) => candidate.startsWith(SOURCE_LIST_MARKER));
	if (line === undefined) {return [];}

	try {
		const parsed: unknown = JSON.parse(line.slice(SOURCE_LIST_MARKER.length).trim());
		if (!Array.isArray(parsed)) {return [];}
		return [...new Set(parsed.filter((value): value is string => {
			if (typeof value !== "string") {return false;}
			try {const url = new URL(value); return url.protocol === "http:" || url.protocol === "https:";}
			catch {return false;}
		}))];
	} catch {return [];}
}

function removeUnsupportedCitations(report: string, allowed: ReadonlySet<string>): string {
	return report.replace(URL_PATTERN, (candidate) => {
		const url = candidate.replace(/[.,;:!?]+$/, "");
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

		const reports = await ctx.parallel(Array.from({ length: investigators }, (_unused, index) => () => ctx.agent(
			`Research this question: ${normalizedQuestion}\n\nUse web_search and follow the search-method skill. Suggested search count is guidance only. Preserve exact URLs returned by search in a SEARCH_SOURCES_JSON: [...] line.`,
			{ presetId: "researcher", label: `investigator ${index + 1}` },
		)));
		const successfulReports = reports.filter((report): report is string => report !== null);
		const sources = [...new Set(successfulReports.flatMap(sourceUrls))];

		if (successfulReports.length === 0) {
			return { question: normalizedQuestion, investigatorReports: [], sources: [], report: null };
		}

		if (sources.length === 0) {
			return { question: normalizedQuestion, investigatorReports: successfulReports, sources: [], report: null };
		}

		const synthesis = await ctx.agent(
			`Synthesize a concise, balanced report answering: ${normalizedQuestion}\n\nINVESTIGATOR REPORTS\n${successfulReports.join("\n\n---\n\n")}\n\nAllowed citation URLs (and the only URLs you may cite):\n${sources.join("\n")}\n\nCite claims with only these exact URLs. If evidence does not support a claim, qualify or omit it.`,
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
