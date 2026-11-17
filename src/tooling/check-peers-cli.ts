#!/usr/bin/env node
import { checkPeers } from "./check-peers.js";

/** `core-reader-check-peers [directory]`: exits 1 when a peer dependency used through core-reader is not declared. */
const result = checkPeers(process.argv[2] ?? process.cwd());
if (result.coreVersion === null) { console.error("@pablosla/core-reader is not a dependency of this project"); process.exit(1); }
console.log(`core-reader ${result.coreVersion}: ${result.used.length} module(s) in use`);
if (!result.coreVersionExact) console.warn(`Warning: pin @pablosla/core-reader to an exact version (found "${result.coreVersion}")`);
for (const item of result.missing) console.error(`Missing dependency "${item.peer}" (needed by ${item.neededBy.join(", ")})`);
process.exit(result.missing.length ? 1 : 0);
