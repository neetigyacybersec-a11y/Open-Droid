#!/usr/bin/env node
// ISSUE-50: sign one exact approval request out of band. The MCP server has no
// confirmation UI; a human or host reviews the blocked result's preview and
// runs this command on the server host with the shared secret.
// ISSUE-166: stdin/file input, structured --json output and a restrictive
// --out file so agent loops can sign and retry without copy/paste.
//
// Usage:
//   ANDROID_MCP_APPROVAL_SECRET=... npm run approve -- '<approval-request>'
//   ANDROID_MCP_APPROVAL_SECRET=... npm run approve -- --json '<approval-request>'
//   printf '%s' "$request" | ANDROID_MCP_APPROVAL_SECRET=... npm run approve -- --json
//   ANDROID_MCP_APPROVAL_SECRET=... npm run approve -- --file req.txt --out token.txt
//
// The printed token is single-use, expires, and only authorizes the tool,
// target and arguments recorded in the request.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { decodeApprovalRequest, signApprovalRequest } from "../dist/executionPolicy.js";

function usage(stream = process.stderr) {
  stream.write(
    [
      "usage: ANDROID_MCP_APPROVAL_SECRET=<32+ chars> npm run approve -- [options] [<approval-request>]",
      "",
      "options:",
      "  --json          print a structured result: token, requestId, expiresAt,",
      "                  fingerprint, passAs (JSON only on stdout; diagnostics on stderr)",
      "  --file <path>   read the approval request from a file",
      "  --out <path>    write the token or JSON to <path> (mode 0600) instead of stdout",
      "  (no argument)   read the approval request from stdin",
      "",
      "The request string is printed as approval-request=... in a blocked tool result.",
      "Pass the printed token to the retried tool call as `approvalToken`.",
      "",
      "Bash retry without retyping:",
      '  token=$(printf \'%s\' "$REQ" | npm run approve -- --json | jq -r .token)',
      "",
      "PowerShell retry without retyping:",
      "  $token = (npm run approve -- --json $req | ConvertFrom-Json).token",
      "",
    ].join("\n"),
  );
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) {
  usage(argv.length === 0 ? process.stderr : process.stdout);
  process.exit(argv.length === 0 ? 2 : 0);
}
if (argv.includes("--version")) {
  process.stdout.write("android-mcp approval signer\n");
  process.exit(0);
}

function optionValue(flag) {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    process.stderr.write(`approve: ${flag} requires a value\n`);
    process.exit(2);
  }
  return value;
}

function fail(message) {
  process.stderr.write(`approve: ${message}\n`);
  usage();
  process.exit(2);
}

const json = argv.includes("--json");
const file = optionValue("--file");
const out = optionValue("--out");

function requestSources() {
  const values = new Set();
  for (const flag of ["--file", "--out"]) {
    const index = argv.indexOf(flag);
    if (index !== -1) values.add(index + 1);
  }
  const positional = argv.filter(
    (arg, index) => !arg.startsWith("--") && !values.has(index),
  );
  if (positional.length > 1 || (file && positional.length === 1)) {
    fail("provide the approval request once: as an argument, via --file, or on stdin");
  }
  if (file) return readFileSync(file, "utf8");
  if (positional.length === 1) return positional[0];
  if (process.stdin.isTTY) return null;
  return readFileSync(0, "utf8");
}

const secret = process.env.ANDROID_MCP_APPROVAL_SECRET ?? "";
if (!secret) {
  process.stderr.write(
    "approve: ANDROID_MCP_APPROVAL_SECRET is not set; use the same secret as the server\n",
  );
  process.exit(2);
}

function emit(payload, fallback) {
  const text = payload === null ? `${fallback}\n` : `${JSON.stringify(payload, null, 2)}\n`;
  if (out) {
    writeFileSync(out, text, { mode: 0o600 });
    chmodSync(out, 0o600); // mode only applies on create; enforce on overwrite too
    return;
  }
  process.stdout.write(text);
}

try {
  const raw = requestSources();
  if (raw === null || raw.replace(/\s+/g, "") === "") {
    fail("missing approval request");
  }
  const request = decodeApprovalRequest(raw.replace(/\s+/g, ""));
  const token = signApprovalRequest(request, secret);
  emit(
    json
      ? {
          token,
          requestId: request.id,
          expiresAt: request.expiresAt,
          fingerprint: request.fingerprint,
          passAs: "approvalToken",
          singleUse: true,
          request,
        }
      : null,
    token,
  );
} catch (error) {
  process.stderr.write(`approve: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
