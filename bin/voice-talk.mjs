#!/usr/bin/env node
// Entry point for `npx voice-talk` / direct execution.
// Defers to tsx so we don't need a separate compile step.
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))
const entry = join(here, "..", "src", "index.ts")
const tsx = join(here, "..", "node_modules", ".bin", "tsx")

const child = spawn(tsx, [entry, ...process.argv.slice(2)], { stdio: "inherit" })
child.on("exit", (code) => process.exit(code ?? 1))
