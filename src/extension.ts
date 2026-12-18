import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { AGENT_ENV, findHostPiDir, stablePath } from "./host-pi.js";
import { defaultLauncherPath, writeLauncher, type LauncherTarget } from "./launcher.js";

export default function piXcode(pi: ExtensionAPI): void {
	if (process.env[AGENT_ENV]) return;

	pi.on("session_start", (event) => {
		if (event.reason !== "startup") return;
		try {
			refreshLauncher();
		} catch {
			// The setup command reports problems. Startup stays quiet.
		}
	});

	pi.registerCommand("xcode-setup", {
		description: "Set up pi-xcode as an Xcode Intelligence agent",
		handler: async (_args, ctx) => {
			try {
				const launcherPath = refreshLauncher();
				ctx.ui.notify(setupInstructions(launcherPath), "info");
			} catch (error) {
				ctx.ui.notify(errorMessage(error), "error");
			}
		},
	});
}

function refreshLauncher(): string {
	const launcherPath = defaultLauncherPath();
	writeLauncher(launcherPath, currentTarget());
	return launcherPath;
}

function currentTarget(): LauncherTarget {
	const hostPiDir = findHostPiDir(process.argv[1]);
	if (!hostPiDir) {
		throw new Error(
			"pi-xcode could not find the Pi install it is running in. Install it with `npm install -g @ttiimmaahh/pi-xcode` instead.",
		);
	}
	return {
		nodePath: stablePath(process.execPath),
		cliPath: fileURLToPath(new URL("./cli.js", import.meta.url)),
		hostPiDir: stablePath(hostPiDir),
	};
}

function setupInstructions(launcherPath: string): string {
	return [
		"pi-xcode is ready. In Xcode, open Settings > Intelligence > Agents > Add an Agent... and enter:",
		"",
		`  Executable:  ${launcherPath}`,
		"  Interpreter: leave blank",
		"  Arguments:   optional, one token per row, such as --debug",
		"",
		"It runs on the Pi you have installed. `pi update --extensions` updates pi-xcode.",
	].join("\n");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
