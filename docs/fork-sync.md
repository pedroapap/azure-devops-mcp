# Fork Sync

This document explains how to maintain this fork of
[microsoft/azure-devops-mcp](https://github.com/microsoft/azure-devops-mcp)
and keep it current with upstream while preserving fork-specific customizations.

## Fork Scope: On-Premises Support

This fork carries customizations for on-premises Azure DevOps Server support,
including Personal Access Token (PAT) authentication.

Quick usage example in `mcp.json`:

Set `PERSONAL_ACCESS_TOKEN` before starting the server. Supported values:

- Base64-encoded `"<email>:<pat>"` (for example, `dXNlckBleGFtcGxlLmNvbTpteS1wYXQ=`)
- Raw PAT string (for example, `my-plain-pat-token`)

```json
{
  "servers": {
    "ado-onprem": {
      "type": "stdio",
      "command": "mcp-server-azuredevops",
      "args": ["${input:ado_org}", "--authentication", "pat"],
      "env": {
        "PERSONAL_ACCESS_TOKEN": "base64-of-email-colon-pat-or-raw-pat",
        "SERVER_URL": "https://azuredevops.contoso.com"
      }
    }
  }
}
```

When `SERVER_URL` is set:

- All requests, including Search and identity lookups, go to
  `${SERVER_URL}/<collection>` instead of the `dev.azure.com`,
  `almsearch.dev.azure.com` and `vssps.dev.azure.com` cloud hosts.
- The PAT safety check also trusts the exact origin (scheme, host and port) of
  `SERVER_URL`, so the PAT is never sent anywhere else.
- Tenant discovery (a cloud-only lookup) is skipped.

### Windows integrated authentication (Kerberos)

Use `--authentication windows` when the MCP process runs on Windows under the
account that should access Azure DevOps Server. The HTTPS server must accept
Negotiate and have a working HTTP service principal for its DNS name. This mode
uses the current Windows session through SSPI. It does not prompt for a password,
read a PAT or fall back to NTLM. The server still enforces the user's permissions.

Install the optional [kerberos](https://github.com/mongodb-js/kerberos) peer
alongside the on-premises package. For example, from a checkout containing
this change, build and test an isolated installation in PowerShell with Node 24:

```powershell
npm ci
$archive = npm pack --silent --ignore-scripts | Select-Object -Last 1
$install = Join-Path $env:LOCALAPPDATA 'ado-mcp-windows'
New-Item -ItemType Directory -Force $install | Out-Null
npm install --prefix $install --no-save "./$archive" kerberos@7
$env:SERVER_URL = 'https://ado.contoso.com/tfs'
node --use-system-ca "$install/node_modules/@azure-devops/mcp/dist/index.js" DefaultCollection --authentication windows
```

In an MCP client use `node` as the command, the absolute path to the installed
entry point and the same arguments as above. Set `SERVER_URL` in the server
environment. Use a separate process for each collection. For a live read-only
check, call `core_list_projects` and compare the results with the signed-in user's
project list. Test a search tool separately if Search is installed.

Only the configured HTTPS origin can receive a ticket. Redirects, cross-origin
artifact downloads and SDK requests requiring a streamed body to be replayed
are unsupported. The SDK retries once on a Negotiate challenge. Direct REST
calls get a new ticket before sending. If authentication fails, verify the
Windows session, corporate network, DNS name, service principal and certificate
trust. For a missing native module, check the installed peer and Node ABI.

### On-Premises Limitations

- **Internal certificate authority**: Node.js does not use the operating
  system's certificate store by default. If the server certificate is issued by
  an internal CA, start the server with `NODE_OPTIONS=--use-system-ca` (Node.js
  22.15+/23.8+) or point `NODE_EXTRA_CA_CERTS` at the CA's PEM file. Otherwise
  every call fails with `unable to verify the first certificate`.
- **Markdown work item fields**: Azure DevOps Server does not support Markdown
  for work item fields, so `wit_work_item_write` rejects `format: "Markdown"`
  (`create`, `update_batch`, `add_child`) with an explicit error. Send HTML
  content with `format: "Html"`, and pass it explicitly for `add_child`, which
  defaults to Markdown. Work item comments support Markdown.
- **Cloud-only features**: Advanced Security (`advsec_*`) and commit search
  (`repo_search_commits`) are not available on Azure DevOps Server. Code, wiki
  and work item search need the Search extension installed on the collection.

### Testing Against a Real Server

Two scripts run the compiled server (`dist/index.js`) over stdio and call the
tools against a real server. Build first with `npm run build`. Both scripts
accept a raw PAT or base64 `"<email>:<pat>"`.

**Read-only smoke test** (`scripts/smoke-test.mjs`). Safe for any project: it
only reads, and discovers projects, repos, builds and work items as it goes.
Tools without data to work on are reported as `SKIP`.

```bash
NODE_OPTIONS=--use-system-ca \
SERVER_URL=https://azuredevops.contoso.com \
PERSONAL_ACCESS_TOKEN=<pat> \
  node scripts/smoke-test.mjs <collection> --project <project> [--only <toolPrefix>]
```

**Sandbox end-to-end test** (`scripts/e2e-sandbox.mjs`). Use only on a
disposable project. It creates its own data inside the project (repo, commits,
branch, pull request, work items, iteration, team capacity, code wiki, test
plan, YAML pipeline and runs), calls every tool and action against that data,
checks each response, and deletes everything it created at the end. All
created items are named `mcp-smoke-<timestamp>`. Nothing is changed at
collection level.

```bash
NODE_OPTIONS=--use-system-ca \
SERVER_URL=https://azuredevops.contoso.com \
PERSONAL_ACCESS_TOKEN=<pat> \
SMOKE_POOL=<agent pool available to the project> \
  node scripts/e2e-sandbox.mjs <collection> <project> [--keep] [--only <toolPrefix>]
```

| Option                   | Purpose                                                                           |
| ------------------------ | --------------------------------------------------------------------------------- |
| `--keep`                 | Leave the created data in place for inspection (no cleanup).                      |
| `--only <prefix>`        | Only call tools whose name starts with the prefix, e.g. `wit_`.                   |
| `SMOKE_TEAM`             | Team to use (default `<project> Team`).                                           |
| `SMOKE_POOL`             | Agent pool for the test pipeline (default `Default`); it must have online agents. |
| `SMOKE_PIPELINE_TIMEOUT` | Seconds to wait for the pipeline run (default 900).                               |
| `SMOKE_SEARCH_TEXT`      | Text for code search (default `Hello`).                                           |
| `SMOKE_OUT`              | Directory for results (default: the OS temp directory).                           |

Each call is reported as `PASS`, `FAIL`, `WARN` (call succeeded but the check
was inconclusive, e.g. the search index has not caught up), `XFAIL` (known not
to work on Azure DevOps Server) or `SKIP`. The script exits with code 1 if
anything failed. The output directory has `report.json` with every request and
response, and `server.log` with the server's debug log (including every URL it
called).

Deleted work items and repositories go to the project recycle bin. Azure
DevOps Server automatically creates a `<repo> CI` pipeline when a repository
with `azure-pipelines.yml` is pushed; cleanup removes it too.

Keep these on-premises changes in `main-on-prem-support` so they survive each
upstream sync.

## Branch Roles

### `main`

The **published branch** of this fork. It is **rebuilt** each time you run the
sync script and must never be edited directly:

- **base**: `upstream/main` (the Microsoft repository)
- **plus**: commits from `main-on-prem-support` cherry-picked on top

> **Do not commit fork-specific changes directly to `main`.**
> They will be overwritten the next time `main` is rebuilt from upstream.

### `main-on-prem-support`

The **durable source** of all fork-specific customizations. Every change that
must survive upstream sync cycles — application logic, configuration, or
maintenance tooling — must be committed here.

When the sync script runs, it uses `git cherry` (patch-ID comparison) to
identify commits from `main-on-prem-support` that have not yet been applied to
`upstream/main`, then cherry-picks them on top of the latest upstream to produce
the new `main`.

## Upstream Remote

The upstream repository is `microsoft/azure-devops-mcp`:

```
git@github.com:microsoft/azure-devops-mcp.git
```

The sync script (`scripts/sync-fork.sh`) automatically configures or refreshes
the `upstream` remote each run. You do not need to set it up manually; you only
need a GitHub SSH key available in your environment.

> The script does **not** assume any particular local remote configuration, so it
> is safe to run in a fresh clone or a CI environment where only `origin` is
> initially defined.

## Adding Fork-Specific Changes

Always commit fork-only changes to `main-on-prem-support`:

```bash
git checkout main-on-prem-support
# edit files
git add <files>
git commit -m "description of fork-specific change"
git push origin main-on-prem-support
```

After pushing, run the sync script to rebuild `main`.

## Running the Sync Script

```bash
# From the repository root
./scripts/sync-fork.sh
```

The script will:

1. Verify the working tree is clean.
2. Configure or refresh the `upstream` remote.
3. Fetch `origin` and `upstream`.
4. Verify `origin/main-on-prem-support` exists.
5. Use `git cherry` to identify commits from `main-on-prem-support` not yet
   applied to `upstream/main` (patch-ID comparison, not SHA comparison — so
   commits already upstreamed with a different SHA are automatically skipped).
6. Create a temporary `main-rebuild` branch from `upstream/main`.
7. Cherry-pick each identified commit onto `main-rebuild`.
8. On success: make `main` point to the rebuilt HEAD and push to `origin` with
   `--force-with-lease`.
9. Delete the temporary `main-rebuild` branch.

## Reproducing a CI Conflict Locally

When the `sync-fork` workflow fails with a cherry-pick conflict, the Actions
log prints a structured diagnostic block that contains everything you need to
reproduce the exact state on your machine. Follow these steps:

```bash
# 1. Clone your fork and add the upstream remote
git clone https://github.com/<username>/azure-devops-mcp.git
cd azure-devops-mcp
git remote add upstream https://github.com/microsoft/azure-devops-mcp.git

# 2. Fetch both remotes to mirror the CI environment
git fetch origin --prune
git fetch upstream --prune

# 3. Create a clean rebuild branch rooted at upstream/main
git checkout -B main-rebuild upstream/main

# 4. List the custom commits not yet applied to upstream (patch-ID comparison)
#    Lines prefixed with '+' are the commits the workflow would cherry-pick.
git cherry upstream/main origin/main-on-prem-support

# 5. Cherry-pick each '+' commit in the listed order until you hit the conflict
#    Replace <COMMIT_SHA> with the SHA printed in the workflow log.
git cherry-pick <COMMIT_SHA>
# The conflicted file(s) shown in the log will contain conflict markers.
```

### Information to capture when reporting a conflict

Copy these values from the workflow log (they appear in the diagnostic block):

| Field              | Example                       |
| ------------------ | ----------------------------- |
| Branch             | `main-on-prem-support`        |
| Commit SHA         | `7a0d80b`                     |
| Commit summary     | `feat: add on-prem support …` |
| Conflicted file(s) | `README.md`                   |

### Resolving the conflict

Once you have reproduced the conflict locally:

1. Fix the conflict markers in each conflicted file.
2. Stage the resolved files:
   ```bash
   git add <resolved-file> ...
   ```
3. Continue the cherry-pick sequence:
   ```bash
   git cherry-pick --continue
   ```
   Repeat steps 1–3 for each further conflicting commit.
4. Once all cherry-picks finish, complete the sync:
   ```bash
   git checkout main
   git reset --hard main-rebuild
   git push origin main --force-with-lease
   ```

> **Tip:** To skip a specific commit instead of resolving it:
>
> ```bash
> git cherry-pick --skip
> ```

## Recovering from Conflicts

If a cherry-pick conflict occurs, the script stops and prints exact next steps.
The general recovery flow is:

1. Fix the conflict markers in each conflicted file.
2. Stage the resolved files:
   ```bash
   git add <resolved-file> ...
   ```
3. Continue the cherry-pick sequence:
   ```bash
   git cherry-pick --continue
   ```
   Repeat steps 1–3 for each further conflicting commit.
4. Once all cherry-picks finish, complete the sync:
   ```bash
   git checkout main
   git reset --hard main-rebuild
   git push origin main --force-with-lease
   ```

> **Tip:** To skip a specific commit instead of resolving it:
>
> ```bash
> git cherry-pick --skip
> ```

## Recommended: Enable `rerere`

Git's `rerere` (reuse recorded resolution) feature remembers how you resolved a
conflict and can re-apply that resolution automatically in future syncs. This is
especially useful for a fork that is periodically rebased onto upstream.

Enable it for this repository only:

```bash
git config rerere.enabled true
```

Or globally on your machine (optional):

```bash
git config --global rerere.enabled true
```

Enabling `rerere` is strongly recommended but optional — the sync script works
without it. See the
[git-rerere documentation](https://git-scm.com/docs/git-rerere) for details.

## One-Time Setup Summary

```bash
# Clone your fork (replace <your-username> with your GitHub username)
git clone git@github.com:<your-username>/azure-devops-mcp.git
cd azure-devops-mcp

# (Recommended) enable rerere for this repo
git config rerere.enabled true

# Add fork-specific commits to main-on-prem-support
git checkout main-on-prem-support
# ... make changes, commit, push ...

# Sync with upstream and rebuild main
./scripts/sync-fork.sh
```
