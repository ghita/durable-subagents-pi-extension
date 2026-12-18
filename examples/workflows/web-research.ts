const MAX_INVESTIGATORS = 3;
const MAX_SOURCES = 15;
const MAX_CONCURRENT_CHECKS = 5;
const SOURCE_TIMEOUT_MS = 5_000;
const URL_PATTERN = /\b[a-z][a-z\d+.-]*:\/\/[^\s<>"`]+/gi;
const SOURCES_START = "--- SOURCES ---";
const SOURCES_END = "--- END SOURCES ---";

type WebResearchInput = { question: string; investigators?: number };
type ReportedSource = { title: string; url?: string; relevance?: string };
type ReachableSource = { title: string; url: string; relevance?: string };
type UnavailableSource = { title: string; url?: string; reason: string };
type WebResearchResult = {
	question: string;
	investigatorReports: Array<string>;
	sources: Array<ReachableSource>;
	unavailableSources: Array<UnavailableSource>;
	report: string;
};

type SourceCheck = { source: ReportedSource; reachable: boolean; reason?: string };

/** Parse the workflow-local, explicitly delimited source blocks from one report. */
function parseReportedSources(report: string): Array<ReportedSource> {
	const start = report.indexOf(SOURCES_START);
	const end = start < 0 ? -1 : report.indexOf(SOURCES_END, start + SOURCES_START.length);

	if (start < 0 || end < 0) {return [];}

	const section = report.slice(start + SOURCES_START.length, end);
	const sources: Array<ReportedSource> = [];
	let current: { title?: string; url?: string; relevance?: string } | undefined;

	for (const rawLine of section.split(/\r?\n/)) {
		const line = rawLine.trim();

		if (line.startsWith("- Title:")) {
			if (current !== undefined) {sources.push(finishSource(current));}

			current = { title: line.slice("- Title:".length).trim() };
		} else if (current !== undefined && line.startsWith("URL:")) {
			current.url = line.slice("URL:".length).trim();
		} else if (current !== undefined && line.startsWith("Relevance:")) {
			current.relevance = line.slice("Relevance:".length).trim();
		}
	}

	if (current !== undefined) {sources.push(finishSource(current));}

	return sources;
}

function finishSource(source: { title?: string; url?: string; relevance?: string }): ReportedSource {
	const title = source.title?.trim() || "Untitled source";
	const relevance = source.relevance?.trim();

	return {
		title,
		...(source.url === undefined ? {} : { url: source.url }),
		...(relevance === undefined || relevance === "" ? {} : { relevance }),
	};
}

/** Parse and validate a source URL for an ordinary HTTP(S) fetch. */
function parseHttpUrl(value: string | undefined): URL | undefined {
	if (value === undefined || value.trim() === "") {return undefined;}

	try {
		const url = new URL(value);

		return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
	} catch {return undefined;}
}

/** Check one source with a bounded GET and stop its body as soon as response headers arrive. */
async function checkSource(source: ReportedSource, fetcher: typeof fetch, signal: AbortSignal): Promise<SourceCheck> {
	const url = source.url;
	const parsedUrl = parseHttpUrl(url);

	if (url === undefined || parsedUrl === undefined) {return { source, reachable: false, reason: "invalid or unsupported URL" };}

	try {
		const timeout = AbortSignal.timeout(SOURCE_TIMEOUT_MS);
		const response = await fetcher(url, {
			method: "GET",
			signal: AbortSignal.any([signal, timeout]),
		});

		void response.body?.cancel().catch(() => undefined);

		return response.status >= 200 && response.status < 300
			? { source, reachable: true }
			: { source, reachable: false, reason: `HTTP ${response.status}` };
	} catch (error) {
		if (signal.aborted) {throw signal.reason ?? error;}

		return { source, reachable: false, reason: error instanceof Error && error.name === "TimeoutError" ? "request timed out" : "network error" };
	}
}

/** Check up to five source URLs at a time using the provided fetch implementation. */
async function checkSources(
	sources: ReadonlyArray<ReportedSource>,
	signal: AbortSignal = new AbortController().signal,
	fetcher: typeof fetch = globalThis.fetch,
): Promise<Array<SourceCheck>> {
	const unique = new Map<string, ReportedSource>();

	for (const source of sources) {
		if (parseHttpUrl(source.url) !== undefined && source.url !== undefined && !unique.has(source.url)) {unique.set(source.url, source);}
	}

	const selected = [...unique.values()].slice(0, MAX_SOURCES);
	const checks: Array<SourceCheck> = [];

	for (let index = 0; index < selected.length; index += MAX_CONCURRENT_CHECKS) {
		checks.push(...await Promise.all(selected.slice(index, index + MAX_CONCURRENT_CHECKS).map((source) => checkSource(source, fetcher, signal))));
	}

	return checks;
}

/** Remove citations not exactly present in the reachable source URL set. */
function removeUnsupportedCitations(report: string, allowed: ReadonlySet<string>): string {
	return report.replace(URL_PATTERN, (candidate, offset: number) => {
		if (allowed.has(candidate)) {return candidate;}

		let url = candidate.replace(/[.,;:!?]+$/, "");
		const openingParentheses = (url.match(/\(/g) ?? []).length;
		let closingParentheses = (url.match(/\)/g) ?? []).length;

		while (url.endsWith(")") && closingParentheses > openingParentheses && !allowed.has(url)) {
			url = url.slice(0, -1);
			closingParentheses--;
		}

		if (!allowed.has(url) && report[offset - 1] === "'" && url.endsWith("'")) {url = url.slice(0, -1);}

		const ending = candidate.slice(url.length);
		return allowed.has(url) ? candidate : `[unsupported source omitted]${ending}`;
	});
}

function unavailableSources(
	reported: ReadonlyArray<ReportedSource>,
	checks: ReadonlyArray<SourceCheck>,
): Array<UnavailableSource> {
	const checked = new Map<string, SourceCheck>();

	for (const check of checks) {
		if (check.source.url !== undefined) {checked.set(check.source.url, check);}
	}
	const seen = new Set<string>();
	const unavailable: Array<UnavailableSource> = [];
	let uniqueUrlCount = 0;

	for (const source of reported) {
		const url = source.url;
		const parsed = parseHttpUrl(url);

		if (url === undefined || url.trim() === "") {
			unavailable.push({ title: source.title, reason: "invalid or unsupported URL" });
			continue;
		}

		if (parsed === undefined) {
			unavailable.push({ title: source.title, reason: "invalid or unsupported URL" });
			continue;
		}

		if (seen.has(url)) {continue;}

		seen.add(url);
		uniqueUrlCount++;

		if (uniqueUrlCount > MAX_SOURCES) {
			unavailable.push({ title: source.title, url, reason: "source limit exceeded" });
			continue;
		}

		const check = checked.get(url);

		if (check !== undefined && !check.reachable) {unavailable.push({ title: source.title, url, reason: check.reason ?? "unavailable" });}
	}

	return unavailable;
}

function appendUnavailableSection(report: string, sources: ReadonlyArray<UnavailableSource>): string {
	const lines = sources.length === 0 ? ["- None."] : sources.flatMap(({ title, url, reason }) => [
		`- ${title}`,
		...(url === undefined ? [] : [`  URL: ${url}`]),
		`  Reason: ${reason}`,
	]);

	return `${report}\n\nUnavailable sources\n${lines.join("\n")}`;
}

export default defineWorkflow<WebResearchInput, WebResearchResult>({
	name: "web-research",
	description: "Run a bounded blocking web-research fan-out, verify reported URLs, then synthesize a cited report.",
	async run(input, ctx) {
		const question = input?.question;
		const investigators = input?.investigators ?? MAX_INVESTIGATORS;
		if (typeof question !== "string" || question.trim() === "") {throw new Error('Provide JSON arguments like {"question":"...","investigators":2}.');}
		const normalizedQuestion = question.trim();

		if (!Number.isInteger(investigators) || investigators < 1 || investigators > MAX_INVESTIGATORS) {
			throw new Error(`investigators must be an integer from 1 to ${MAX_INVESTIGATORS}.`);
		}

		const investigations = await ctx.parallel(Array.from({ length: investigators }, (_unused, index) => () => ctx.agent(
			`Research this question: ${normalizedQuestion}\n\nUse web_search and follow the search-method skill. Return concise findings grounded in your research. Do not invent sources or claims. End your report with a clearly delimited source section using exactly this format:\n${SOURCES_START}\n- Title: source title\n  URL: exact reported URL\n  Relevance: one brief note explaining its relevance\n${SOURCES_END}\nInclude only sources you actually used. This report format is not proof of how a URL was discovered or that it came from web_search.`,
			{ presetId: "researcher", label: `investigator ${index + 1}` },
		)));
		const successfulReports = investigations.filter((report): report is string => report !== null);
		const reported = successfulReports.flatMap(parseReportedSources);
		const uniqueSources = new Map<string, ReportedSource>();

		for (const source of reported) {
			if (parseHttpUrl(source.url) !== undefined && source.url !== undefined && !uniqueSources.has(source.url)) {uniqueSources.set(source.url, source);}
		}

		const overflowSources = [...uniqueSources.values()].slice(MAX_SOURCES).map((source): SourceCheck => ({ source, reachable: false, reason: "source limit exceeded" }));
		const checks = await checkSources(reported, ctx.signal);
		const allChecks = [...checks, ...overflowSources];
		const reachable = allChecks.flatMap(({ source, reachable: isReachable }) => {
			if (!isReachable || source.url === undefined) {return [];}

			return [{ title: source.title, url: source.url, ...(source.relevance === undefined ? {} : { relevance: source.relevance }) }];
		});
		const unavailable = unavailableSources(reported, allChecks);

		if (reachable.length === 0) {
			const noSources = "No reported sources were reachable; synthesis was skipped.";
			return {
				question: normalizedQuestion,
				investigatorReports: successfulReports,
				sources: [],
				unavailableSources: unavailable,
				report: appendUnavailableSection(noSources, unavailable),
			};
		}

		const allowedUrls = [...new Set(reachable.map(({ url }) => url))];
		const synthesis = await ctx.agent(
			`Synthesize a concise, balanced report answering: ${normalizedQuestion}\n\nINVESTIGATOR REPORTS\n${successfulReports.join("\n\n---\n\n")}\n\nAllowed citation URLs (the only URLs you may cite):\n${allowedUrls.join("\n")}\n\nCite claims with only these exact URLs. These URLs were reported by investigators and returned a reachable HTTP(S) response; this does not establish web_search provenance. If evidence does not support a claim, qualify or omit it.`,
			{ presetId: "review", label: "research synthesis" },
		);
		const synthesisReport = synthesis === null ? "Synthesis did not produce a report." : removeUnsupportedCitations(synthesis, new Set(allowedUrls));

		return {
			question: normalizedQuestion,
			investigatorReports: successfulReports,
			sources: reachable,
			unavailableSources: unavailable,
			report: appendUnavailableSection(synthesisReport, unavailable),
		};
	},
});
