#!/usr/bin/env node
/**
 * Print a client key you can paste into .env.
 *
 *   OPENLLMROUTER_KEY=$(npx tsx scripts/make-key.ts)
 *
 * or, on Windows PowerShell:
 *
 *   $env:OPENLLMROUTER_KEY = npx tsx scripts/make-key.ts
 */
import { randomBytes } from "node:crypto";

// 32 bytes -> 43 url-safe characters. No padding handling, no ambiguous glyphs,
// and enough entropy that nobody brute-forces it over a home network.
console.log(randomBytes(32).toString("base64url"));
