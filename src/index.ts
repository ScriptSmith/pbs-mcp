#!/usr/bin/env node
/**
 * pbs-mcp — stdio MCP server that proxies PBS scheduler commands to a head
 * node over SSH. All remote command execution goes through `runRemote`, which
 * argv-quotes every token before handing the resulting string to `ssh`.
 */

import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Permissive but safe — SSH host aliases / hostnames / user@host forms.
// Rejects anything starting with "-" (ssh option injection) and shell metachars.
const HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9_.\-@:]*$/;

interface Config {
  sshHost: string;
  pbsBin: string;
  sshOpts: string[];
  timeoutMs: number;
}

/** POSIX single-quote shell escape — identical semantics to Python's shlex.quote. */
function shellQuote(s: string): string {
  if (s === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

class RemoteError extends Error {}

async function runRemote(
  config: Config,
  pbsCmd: string,
  args: string[],
  stdin?: string,
): Promise<string> {
  const remoteArgv = [`${config.pbsBin}/${pbsCmd}`, ...args];
  const remoteCmd = remoteArgv.map(shellQuote).join(" ");
  const sshArgv = [...config.sshOpts, "--", config.sshHost, remoteCmd];

  return await new Promise((resolve, reject) => {
    const child = spawn("ssh", sshArgv, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new RemoteError(
          `SSH command timed out after ${config.timeoutMs}ms: ${pbsCmd} ${args.join(" ")}`,
        ),
      );
    }, config.timeoutMs);

    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new RemoteError(`failed to spawn ssh: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
        reject(new RemoteError(`${pbsCmd} failed on ${config.sshHost}: ${detail}`));
      }
    });

    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: msg }], isError: true };
}

function resolveConfig(argv: string[]): Config {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: "string" },
      "bin-path": { type: "string" },
      "ssh-option": { type: "string", multiple: true },
      timeout: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const host = values.host ?? process.env.PBS_SSH_HOST;
  if (!host) {
    process.stderr.write(
      "pbs-mcp: --host (or PBS_SSH_HOST) is required — ssh alias for the PBS head node.\n",
    );
    process.exit(2);
  }
  if (!HOST_RE.test(host)) {
    process.stderr.write(
      `pbs-mcp: invalid --host ${JSON.stringify(host)}: must match ${HOST_RE} ` +
        "(prevents ssh option injection like '-oProxyCommand=...').\n",
    );
    process.exit(2);
  }

  const binPath = (values["bin-path"] ?? process.env.PBS_BIN_PATH ?? "/opt/pbs/bin").replace(
    /\/+$/,
    "",
  );
  const sshOpts =
    values["ssh-option"] ??
    (process.env.PBS_SSH_OPTS ? splitEnvOpts(process.env.PBS_SSH_OPTS) : []);
  const timeoutSec = values.timeout
    ? Number(values.timeout)
    : Number(process.env.PBS_SSH_TIMEOUT ?? "60");
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    process.stderr.write(`pbs-mcp: invalid --timeout ${timeoutSec}\n`);
    process.exit(2);
  }

  return { sshHost: host, pbsBin: binPath, sshOpts, timeoutMs: timeoutSec * 1000 };
}

/** Minimal POSIX-shell-like tokenizer for PBS_SSH_OPTS env var. */
function splitEnvOpts(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (const ch of raw) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "\\") escaped = true;
      else current += ch;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function printHelp(): void {
  process.stdout.write(`Usage: pbs-mcp [options]

Stdio MCP server that proxies PBS commands to a head node over SSH.

Options:
  --host HOST              SSH host or alias for the PBS head node
                           (env: PBS_SSH_HOST). Required.
  --bin-path DIR           Directory on the remote host containing PBS
                           binaries (env: PBS_BIN_PATH, default /opt/pbs/bin).
  --ssh-option OPT         Extra argument forwarded to ssh (repeatable).
                           Falls back to shlex-split PBS_SSH_OPTS.
  --timeout SECONDS        Per-command SSH timeout
                           (env: PBS_SSH_TIMEOUT, default 60).
  -h, --help               Show this help and exit.
`);
}

function registerTools(server: McpServer, config: Config): void {
  const JobId = z.string().describe("PBS job id, e.g. '12345.headnode'.");

  server.registerTool(
    "list_jobs",
    {
      description: "List PBS jobs via `qstat`.",
      inputSchema: {
        user: z
          .string()
          .optional()
          .describe("Filter by PBS username. Omit for all jobs visible to the ssh user."),
        queue: z.string().optional().describe("Filter by queue name."),
        detailed: z
          .boolean()
          .optional()
          .describe("Include full job detail (qstat -f). Verbose."),
      },
    },
    async ({ user, queue, detailed }) => {
      const args: string[] = [];
      if (detailed) args.push("-f");
      if (user) args.push("-u", user);
      if (queue) args.push("-q", queue);
      try {
        return textResult(await runRemote(config, "qstat", args));
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "get_job",
    {
      description: "Show full detail for a single PBS job via `qstat -f`.",
      inputSchema: { job_id: JobId },
    },
    async ({ job_id }) => {
      try {
        return textResult(await runRemote(config, "qstat", ["-f", job_id]));
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "submit_job",
    {
      description:
        "Submit a PBS job by piping `script` to `qsub` over SSH. Returns the job id.",
      inputSchema: {
        script: z
          .string()
          .describe(
            "Full PBS batch script contents. Typically starts with '#!/bin/bash' " +
              "followed by '#PBS' directives, then commands.",
          ),
        name: z.string().optional().describe("Optional job name (passed as -N)."),
        queue: z.string().optional().describe("Optional queue to submit to (passed as -q)."),
        extra_args: z
          .array(z.string())
          .optional()
          .describe(
            "Additional qsub arguments, each element one token " +
              "(e.g. ['-l', 'select=1:ncpus=4', '-l', 'walltime=01:00:00']).",
          ),
      },
    },
    async ({ script, name, queue, extra_args }) => {
      const args: string[] = [];
      if (name) args.push("-N", name);
      if (queue) args.push("-q", queue);
      if (extra_args?.length) args.push(...extra_args);
      args.push("-"); // qsub reads script from stdin
      try {
        const out = await runRemote(config, "qsub", args, script);
        return textResult(out.trim());
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "delete_job",
    {
      description: "Delete a PBS job via `qdel`.",
      inputSchema: {
        job_id: JobId,
        force: z
          .boolean()
          .optional()
          .describe("Force-delete even if the job is unresponsive (qdel -W force)."),
      },
    },
    async ({ job_id, force }) => {
      const args: string[] = [];
      if (force) args.push("-W", "force");
      args.push(job_id);
      try {
        const out = await runRemote(config, "qdel", args);
        return textResult(out.trim() || `Deleted ${job_id}`);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "hold_job",
    {
      description: "Place a hold on a PBS job via `qhold`.",
      inputSchema: { job_id: JobId },
    },
    async ({ job_id }) => {
      try {
        const out = await runRemote(config, "qhold", [job_id]);
        return textResult(out.trim() || `Held ${job_id}`);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "release_job",
    {
      description: "Release a held PBS job via `qrls`.",
      inputSchema: { job_id: JobId },
    },
    async ({ job_id }) => {
      try {
        const out = await runRemote(config, "qrls", [job_id]);
        return textResult(out.trim() || `Released ${job_id}`);
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "list_queues",
    { description: "List PBS queues via `qstat -Q`.", inputSchema: {} },
    async () => {
      try {
        return textResult(await runRemote(config, "qstat", ["-Q"]));
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    "list_nodes",
    {
      description: "List PBS compute nodes via `pbsnodes`.",
      inputSchema: {
        detailed: z
          .boolean()
          .optional()
          .describe("Show full node detail (pbsnodes -a). Otherwise, list names only."),
      },
    },
    async ({ detailed }) => {
      const args = detailed ? ["-a"] : ["-l", "all"];
      try {
        return textResult(await runRemote(config, "pbsnodes", args));
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}

async function main(): Promise<void> {
  const config = resolveConfig(process.argv.slice(2));

  const server = new McpServer({ name: "pbs-mcp", version: "0.1.0" });
  registerTools(server, config);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Clean exit on signals — default Node behavior leaves stdin readers
  // hanging if they're waiting on data.
  const quit = () => process.exit(0);
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
}

main().catch((err) => {
  process.stderr.write(`pbs-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
