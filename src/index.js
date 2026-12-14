// The entry point named by action.yml. Kept apart from main.js, so that running it never depends on comparing
// paths, which differ where the runner's work directory is a symbolic link.

import { run } from "./main.js";

process.exitCode = await run(process.env);
