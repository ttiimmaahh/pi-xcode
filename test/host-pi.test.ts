import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findHostPiDir, stablePath } from "../src/host-pi.js";
import { launcherScript, writeLauncher } from "../src/launcher.js";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-xcode-"));
}

function writeJson(path: string, value: unknown): void {
	writeFileSync(path, JSON.stringify(value));
}

describe("findHostPiDir", () => {
	it("walks up from the real entry path to the Pi package", () => {
		const root = tempDir();
		const piDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
		mkdirSync(join(piDir, "dist", "bundle"), { recursive: true });
		writeJson(join(piDir, "package.json"), { name: "@earendil-works/pi-coding-agent" });
		writeFileSync(join(piDir, "dist", "bundle", "cli.js"), "");
		mkdirSync(join(root, "bin"));
		symlinkSync(join(piDir, "dist", "bundle", "cli.js"), join(root, "bin", "pi"));

		expect(findHostPiDir(join(root, "bin", "pi"))).toBe(statPath(piDir));
	});

	it("returns undefined outside a Pi install", () => {
		const root = tempDir();
		writeJson(join(root, "package.json"), { name: "something-else" });
		writeFileSync(join(root, "cli.js"), "");

		expect(findHostPiDir(join(root, "cli.js"))).toBeUndefined();
		expect(findHostPiDir(undefined)).toBeUndefined();
	});
});

describe("stablePath", () => {
	it("swaps a Homebrew Cellar version path for the opt link", () => {
		const prefix = tempDir();
		mkdirSync(join(prefix, "opt", "node", "bin"), { recursive: true });
		writeFileSync(join(prefix, "opt", "node", "bin", "node"), "");

		expect(stablePath(`${prefix}/Cellar/node/24.1.0/bin/node`)).toBe(
			`${prefix}/opt/node/bin/node`,
		);
	});

	it("keeps paths that have no opt link", () => {
		expect(stablePath("/nowhere/Cellar/node/24.1.0/bin/node")).toBe(
			"/nowhere/Cellar/node/24.1.0/bin/node",
		);
		expect(stablePath("/usr/local/bin/node")).toBe("/usr/local/bin/node");
	});
});

describe("launcher", () => {
	const target = {
		nodePath: "/opt/node/bin/node",
		cliPath: "/Users/o'neil/pi-xcode/dist/cli.js",
		hostPiDir: "/opt/pi",
	};

	it("quotes paths and passes arguments through", () => {
		const dir = tempDir();
		const path = join(dir, "pi-xcode");
		writeLauncher(path, { ...target, nodePath: "/bin/echo" });

		const output = execFileSync(path, ["--debug", "two words"], { encoding: "utf8" });
		expect(output).toBe("/Users/o'neil/pi-xcode/dist/cli.js --debug two words\n");
		expect(launcherScript(target)).toContain("export PI_XCODE_HOST_PI='/opt/pi'");
	});

	it("writes only when the script changes", () => {
		const path = join(tempDir(), "bin", "pi-xcode");

		expect(writeLauncher(path, target)).toBe(true);
		expect(writeLauncher(path, target)).toBe(false);
		expect(statSync(path).mode & 0o777).toBe(0o755);
		expect(writeLauncher(path, { ...target, hostPiDir: "/opt/pi2" })).toBe(true);
		expect(readFileSync(path, "utf8")).toContain("/opt/pi2");
	});
});

function statPath(path: string): string {
	return execFileSync("realpath", [path], { encoding: "utf8" }).trim();
}
