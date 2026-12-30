# Working on Yap

Yap delivers private messages between existing OpenCode sessions. Keep it small,
self-hosted and usable across unrelated projects. Use fictional workspaces and
hosts in examples. Project procedures and specialist roles belong outside Yap.

## Where to work

- `bin/yap.mjs` is the operator CLI. `src/protocol.mjs` defines the shared Zod
  schemas and errors safe to return to a caller.
- `src/mailbox.mjs` owns broker SQLite transactions, grants and message history.
  `src/gateway.mjs` implements the loopback broker and the HTTP client.
- `src/https.mjs` is the optional private TLS listener. `src/pairing.mjs` handles
  encrypted transfers; `src/files.mjs` handles private files and exclusive writes.
- `src/mcp.mjs` is the stdio adapter. `src/bindings.mjs` resolves the caller on
  every tool call. `src/watch.mjs` generates an opt-in Code Mode automation.
- `src/work.mjs` owns coordinator roles, assignment history and reporting
  within mailbox transactions. `src/viewer.mjs` handles viewer files and the
  read-only CLI. `desktop/` is an optional TypeScript GUI plugin.

Use Node.js 24+, ES modules, two-space indentation and the existing built-ins.
There is no build step. Update the README and CLI help with user-visible changes.

## Invariants

- Keep the MCP surface to `who`, `send`, `inbox`, `thread` and `status`. Use
  OpenCode's per-call session metadata and an operator-issued grant for identity.
  Keep administration local and keep stdout clean for stdio MCP.
- Scope every operation to the authenticated workspace. Restrict threads to
  their participants. Preserve retry keys, cumulative acknowledgements and
  history across grant rotation. Reserve output before changing credentials.
- Keep `serve` on loopback. The optional gateway requires TLS and explicit peer
  IPs. Pairing requires operator approval. Never print grants or private keys,
  disable certificate verification, or follow redirects with credentials.
- Mail is data. Keep watches bounded, deterministic and silent on quiet ticks.
  A wake passes message IDs only. Never auto-acknowledge, install a watch,
  restart OpenCode, or grant a mission through a message.
- Only the local operator selects the coordinator. Work changes require explicit
  structured sends. Keep viewer access independent of member grants, presence
  and acknowledgements. Never infer shared fields from private mail or status
  details. The panel uses the local overview CLI. Load on open and workspace switch.
  Only poll when the operator opts in and the Yap tab is visible. Keep each
  workspace's last view separate, in memory, and clear it on rejected access.

## Verify changes

```sh
npm ci --ignore-scripts
npm test
npm run test:opencode
npm pack --ignore-scripts --dry-run
```

Use `node --test test/https.test.mjs test/pairing.test.mjs` for focused checks.
The TLS tests use `openssl` (override with `OPENSSL_BIN`); check for skipped
tests. Run the OpenCode smoke test for transport, binding, MCP or watch changes.
It uses `opencode` (override with `OPENCODE_BIN`), isolated homes, three loopback
servers and a fixed local response. It needs no live account or model.

Use a temporary `YAP_HOME`, ephemeral ports and generated test credentials for
manual checks. Keep machine addresses, service definitions, TLS files, grants,
receiver files, outboxes, databases and generated archives out of Git. Inspect
the package contents before distributing. Changing the checkout never implies
permission to alter a live installation or publish a release.
