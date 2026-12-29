import { parse } from "yaml";
import { stripBom } from "./text.ts";

type ParsedFrontmatter<T extends Record<string, unknown>> = {
	frontmatter: T;
	body: string;
};

const normalizeNewlines = (value: string): string => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

const YAML_VALUE_INDICATOR = /^[[\]{}|>&*!%@`'"#-]/;

/**
 * Some skill frontmatters have a plain scalar description containing ": " (for example
 * "Text. Returns: API types"), which YAML rejects as a nested mapping. Quoting those top-level
 * plain scalars recovers the file without loosening YAML parsing for anything else.
 */
function repairPlainScalars(yamlString: string): string {
	return yamlString
		.split("\n")
		.map((line) => {
			const match = line.match(/^([A-Za-z0-9_-]+):\s+(\S.*)$/);
			if (!match) return line;
			const [, key, value] = match;
			if (!value.includes(": ") || YAML_VALUE_INDICATOR.test(value)) return line;
			return `${key}: ${JSON.stringify(value.trim())}`;
		})
		.join("\n");
}

const extractFrontmatter = (content: string): { yamlString: string | null; body: string } => {
	const normalized = normalizeNewlines(stripBom(content));

	if (!normalized.startsWith("---")) {
		return { yamlString: null, body: normalized };
	}

	const endIndex = normalized.indexOf("\n---", 3);
	if (endIndex === -1) {
		return { yamlString: null, body: normalized };
	}

	return {
		yamlString: normalized.slice(4, endIndex),
		body: normalized.slice(endIndex + 4).trim(),
	};
};

export const parseFrontmatter = <T extends Record<string, unknown> = Record<string, unknown>>(
	content: string,
	options?: { repairPlainScalars?: boolean },
): ParsedFrontmatter<T> => {
	const { yamlString, body } = extractFrontmatter(content);
	if (!yamlString) {
		return { frontmatter: {} as T, body };
	}
	let parsed: unknown;
	try {
		parsed = parse(yamlString);
	} catch (error) {
		if (!options?.repairPlainScalars) throw error;
		parsed = parse(repairPlainScalars(yamlString));
	}
	return { frontmatter: (parsed ?? {}) as T, body };
};

export const stripFrontmatter = (content: string): string => parseFrontmatter(content).body;

export const stripFrontmatterLenient = (content: string): string =>
	parseFrontmatter(content, { repairPlainScalars: true }).body;
