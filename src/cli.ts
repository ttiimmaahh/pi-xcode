#!/usr/bin/env node

import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGENT_ENV, HOST_PI_ENV, useHostPi } from "./host-pi.js";

process.env[AGENT_ENV] = "1";
const hostPiDir = process.env[HOST_PI_ENV];
if (hostPiDir) {
	if (!existsSync(join(hostPiDir, "package.json"))) {
		process.stderr.write(
			`pi-xcode: Pi is no longer installed at ${hostPiDir}. Start Pi and run /xcode-setup to fix the launcher.\n`,
		);
		process.exit(1);
	}
	useHostPi(hostPiDir);
}
await import("./main.js");
