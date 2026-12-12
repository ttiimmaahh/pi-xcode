import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { HOST_PI_ENV } from "./host-pi.js";

export interface LauncherTarget {
	nodePath: string;
	cliPath: string;
	hostPiDir: string;
}

export function defaultLauncherPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "pi-xcode", "bin", "pi-xcode");
}

export function launcherScript(target: LauncherTarget): string {
	return [
		"#!/bin/sh",
		"# Written by the pi-xcode Pi extension. Run /xcode-setup in Pi to refresh it.",
		`export ${HOST_PI_ENV}=${shellQuote(target.hostPiDir)}`,
		`exec ${shellQuote(target.nodePath)} ${shellQuote(target.cliPath)} "$@"`,
		"",
	].join("\n");
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function writeLauncher(path: string, target: LauncherTarget): boolean {
	const script = launcherScript(target);
	if (readText(path) === script) return false;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, script, "utf8");
	chmodSync(path, 0o755);
	return true;
}

function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}
