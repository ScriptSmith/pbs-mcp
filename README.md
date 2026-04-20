# pbs-mcp

A stdio [Model Context Protocol](https://modelcontextprotocol.io) server that
proxies [PBS](https://openpbs.org/) scheduler commands (`qstat`, `qsub`,
`qdel`, `qhold`, `qrls`, `pbsnodes`) to an HPC head node over SSH, so an MCP
client (Claude Code, Claude Desktop, etc.) can list and manage your batch
jobs.

## Tools

| Tool | PBS command | Purpose |
| --- | --- | --- |
| `list_jobs` | `qstat [-u USER] [-q QUEUE] [-f]` | List jobs (optionally filtered) |
| `get_job` | `qstat -f JOBID` | Full detail for one job |
| `submit_job` | `qsub [-N …] [-q …] -` | Submit a batch script (piped via stdin) |
| `delete_job` | `qdel [-W force] JOBID` | Cancel a job |
| `hold_job` | `qhold JOBID` | Place a user hold |
| `release_job` | `qrls JOBID` | Release a user hold |
| `list_queues` | `qstat -Q` | List queues |
| `list_nodes` | `pbsnodes -a` or `pbsnodes -l all` | List compute nodes |

## Prerequisites

- Node.js ≥ 20
- An `ssh` client with a working config for the head node. The server shells
  out to `ssh HOST <pbs-command>`, so passwordless auth must already be set
  up — typically a key agent and an `~/.ssh/config` entry:

  ```sshconfig
  Host myhpc
      Hostname myhpc.example.edu
      User myuser
      IdentityFile ~/.ssh/id_hpc
  ```

## Install

Published form (once it's on npm):

```sh
npx pbs-mcp --host myhpc
```

From a local checkout:

```sh
npm install
npm run build
./dist/index.js --host myhpc
# or:
npx . --host myhpc
```

## Configuration

Every option has both a CLI flag and an environment-variable fallback. CLI
flags take precedence.

| Flag | Env var | Default | Meaning |
| --- | --- | --- | --- |
| `--host HOST` | `PBS_SSH_HOST` | *(required)* | SSH host/alias for the PBS head node |
| `--bin-path DIR` | `PBS_BIN_PATH` | `/opt/pbs/bin` | Directory of PBS binaries on the remote host |
| `--ssh-option OPT` (repeatable) | `PBS_SSH_OPTS` (shlex-split) | *(none)* | Extra arguments forwarded to `ssh` |
| `--timeout SECONDS` | `PBS_SSH_TIMEOUT` | `60` | Per-command SSH timeout |

Examples:

```sh
# Minimal — rely on ~/.ssh/config for everything
npx pbs-mcp --host myhpc

# Explicit key and longer timeout
npx pbs-mcp --host myhpc --ssh-option=-i --ssh-option=~/.ssh/id_hpc --timeout 120

# Env-var style
PBS_SSH_HOST=myhpc PBS_SSH_TIMEOUT=120 npx pbs-mcp
```

## Using with Claude Code / Claude Desktop

Add to `~/.claude.json` (or a project-scoped `.mcp.json` / the Claude Desktop
MCP config):

```json
{
  "mcpServers": {
    "pbs": {
      "command": "npx",
      "args": ["-y", "pbs-mcp", "--host", "myhpc"]
    }
  }
}
```

For a local checkout before publishing:

```json
{
  "mcpServers": {
    "pbs": {
      "command": "node",
      "args": ["/path/to/pbs-mcp/dist/index.js", "--host", "myhpc"]
    }
  }
}
```

Then in a Claude Code session:

```
> list my jobs
> submit this script to the cpu_inter queue: #!/bin/bash …
```

## Security

- **`submit_job` is remote code execution** on the HPC as your SSH user. Any
  client able to call it can run arbitrary commands via a batch script.
  Treat this MCP as equivalent to giving its caller a shell on the head node.
  Do not expose it to agents that consume untrusted external input without a
  human-in-the-loop approval step.
- Tool arguments are passed through a POSIX single-quote shell escape before
  being handed to the remote shell, so LLM-supplied values cannot break out
  of their token. `--` is also passed to `ssh` before the host/remote-command
  so nothing can be misread as an ssh option.
- The `--host` value is validated against `^[A-Za-z0-9_][A-Za-z0-9_.\-@:]*$`
  to prevent ssh option injection (e.g. `-oProxyCommand=evil`).
  `--ssh-option` values are operator-supplied and trusted.
- Tighten the blast radius further with a restricted SSH key in
  `~/.ssh/authorized_keys` on the head node that pins
  `command="…"` or a `ForceCommand` wrapper allowing only `/opt/pbs/bin/*`.
- `qstat -f` output can include script contents, environment variables, and
  job output paths. The MCP does not redact.

## License

MIT — see [LICENSE](LICENSE).
