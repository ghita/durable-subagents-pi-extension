export function packageNameFromSpecifier(specifier: string): string | null;
export function extractRuntimeImports(source: string, fileName: string): Array<string>;
export function findSourceRoots(repository: string): Array<{ directory: string; manifest: string }>;
export function checkRuntimeDependencies(repository: string): Array<string>;
