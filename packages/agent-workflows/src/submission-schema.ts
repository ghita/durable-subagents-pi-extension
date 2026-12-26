import type { WorkflowJsonObject, WorkflowJsonValue } from "./execution.ts";

// Keep this vocabulary to constraints with the same JSON-value semantics in the workflow checker
// and the installed Durable tool validator. In particular, they don't share a format registry.
const stringKeywords = new Set(["title", "description"]);
const lengthKeywords = new Set(["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]);
const numberKeywords = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);

const keywordsByType = new Map<WorkflowJsonValue, ReadonlyArray<string>>([
	["object", ["properties", "required", "additionalProperties", "minProperties", "maxProperties"]],
	["array", ["items", "minItems", "maxItems"]],
	["string", ["minLength", "maxLength", "pattern"]],
	["number", [...numberKeywords]],
	["integer", [...numberKeywords]],
	["boolean", []],
	["null", []],
]);

function isSchemaObject(value: WorkflowJsonValue): value is WorkflowJsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: string | symbol | WorkflowJsonValue): value is string {
	return typeof value === "string";
}

// TypeBox can check inherited members; Durable checks only own properties.
function isSupportedPropertyName(value: WorkflowJsonValue): boolean {
	return isString(value) && !Object.hasOwn(Object.prototype, value);
}

function isNumber(value: WorkflowJsonValue): value is number {
	return typeof value === "number";
}

function isScalar(value: WorkflowJsonValue): value is string | number | boolean | null {
	return value === null || typeof value !== "object";
}

/** Report the first unsupported or malformed keyword in a JSON-compatible output schema. */
export function unsupportedSubmissionKeyword(value: WorkflowJsonValue, path = "$"): string | undefined {
	if (!isSchemaObject(value)) {return path;}

	const type = value.type;
	const typed = keywordsByType.get(type);

	if (typed === undefined && (type !== undefined || (value.anyOf === undefined && value.enum === undefined))) {return `${path}.type`;}

	for (const key of Reflect.ownKeys(value)) {
		if (key === "~kind" || key === "~optional" || key === "~readonly") {
			if (!Object.prototype.propertyIsEnumerable.call(value, key)) {continue;}
		}

		const field = `${path}.${String(key)}`;

		if (!isString(key) || !Object.prototype.propertyIsEnumerable.call(value, key)) {return field;}

		const keyword = value[key];

		if (stringKeywords.has(key)) {
			if (isString(keyword)) {continue;}
		} else if (key === "type") {continue;}
		else if (key === "const") {
			if (isScalar(keyword)) {continue;}
		} else if (key === "enum") {
			if (Array.isArray(keyword) && keyword.length > 0 && keyword.every(isScalar)) {continue;}
		} else if (key === "anyOf") {
			if (Array.isArray(keyword) && keyword.length > 0) {
				for (const [index, branch] of keyword.entries()) {
					const unsupported = unsupportedSubmissionKeyword(branch, `${field}[${index}]`);

					if (unsupported !== undefined) {return unsupported;}
				}

				continue;
			}
		} else if (typed?.includes(key)) {
			if (lengthKeywords.has(key) && isNumber(keyword) && Number.isSafeInteger(keyword) && keyword >= 0) {continue;}

			if (numberKeywords.has(key) && isNumber(keyword)) {continue;}

			if (key === "additionalProperties" && (keyword === true || keyword === false)) {continue;}

			if (key === "required" && Array.isArray(keyword) && keyword.every(isSupportedPropertyName) && new Set(keyword).size === keyword.length) {continue;}

			if (key === "pattern" && isString(keyword)) {
				try {new RegExp(keyword, "u"); continue;}
				catch {return field;}
			}

			if (key === "items") {
				const unsupported = unsupportedSubmissionKeyword(keyword, field);

				if (unsupported !== undefined) {return unsupported;}

				continue;
			}

			if (key === "properties" && isSchemaObject(keyword)) {
				for (const [name, property] of Object.entries(keyword)) {
					const propertyPath = `${field}[${JSON.stringify(name)}]`;

					if (!isSupportedPropertyName(name)) {return propertyPath;}

					const unsupported = unsupportedSubmissionKeyword(property, propertyPath);

					if (unsupported !== undefined) {return unsupported;}
				}

				continue;
			}
		}

		return field;
	}

	return undefined;
}
