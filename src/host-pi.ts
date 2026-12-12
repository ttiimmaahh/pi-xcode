import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const HOST_PI_ENV = "PI_XCODE_HOST_PI";
export const AGENT_ENV = "PI_XCODE_AGENT";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const HOST_SPECIFIER = /^(@earendil-works\/|typebox(\/|$))/;

export function findHostPiDir(entryPath: string | undefined): string | undefined {
	if (!entryPath) return undefined;
	let dir: string;
	try {
		dir = dirname(realpathSync(entryPath));
	} catch {
		return undefined;
	}
	while (true) {
		if (readPackageName(join(dir, "package.json")) === PI_PACKAGE) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function readPackageName(path: string): string | undefined {
	try {
		const name = (JSON.parse(readFileSync(path, "utf8")) as { name?: unknown }).name;
		return typeof name === "string" ? name : undefined;
	} catch {
		return undefined;
	}
}

export function stablePath(path: string): string {
	const match = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.*)$/.exec(path);
	if (!match) return path;
	const optPath = `${match[1]}/opt/${match[2]}/${match[3]}`;
	return existsSync(optPath) ? optPath : path;
}

export function useHostPi(hostPiDir: string): void {
	const parentURL = pathToFileURL(join(hostPiDir, "package.json")).href;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (!HOST_SPECIFIER.test(specifier)) return nextResolve(specifier, context);
			return nextResolve(specifier, { ...context, parentURL });
		},
	});
}
