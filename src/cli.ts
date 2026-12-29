#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { run } from "./program.js";
import { EXIT_STOPPED } from "./run.js";

// The first Ctrl-C stops cleanly, the second one at once. SIGHUP comes when somebody closes the window.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => (stop.signal.aborted ? process.exit(EXIT_STOPPED) : stop.abort()));

// `novitora run ... | head -1`: the reader has what it wanted, and the work goes on without it.
let hasReader = true;
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (hasReader && error.code !== "EPIPE") throw error;
  hasReader = false;
});

process.exitCode = await run(process.argv.slice(2), { signal: stop.signal });
// Somebody has stopped it, and a pager on hold still has not taken the last piece. It gets a moment, not for ever.
if (stop.signal.aborted) setTimeout(() => process.exit(), 1000).unref();
