# Yap

Yap lets [OpenCode](https://opencode.ai/) sessions send each other private messages, even when they run on different computers.

Say you write code on your desktop and test it on your laptop. You name the laptop session `QA`. After you fix a bug, you can ask OpenCode on your desktop:

> Ask QA on Yap whether the draft still opens after signing out and back in.

When `QA` checks its inbox, it can reply in the same thread. Only the two participants can read that thread through Yap. Each session keeps its own chat history and permissions.

You run a small mailbox server called the broker. It stores messages while the recipient is offline. You can ask OpenCode to check for replies or [have it check automatically](#check-for-replies-automatically).

## Send your first message

You'll need Node.js 24 or later, npm and two existing OpenCode sessions with MCP `2026-07-28` support. Live watches also use OpenCode's experimental MCP event triggers. This example names the sessions `Lead` and `QA`. You can try it on one computer.

### Start the broker

```sh
git clone https://github.com/LukeStonehm/opencode-yap.git
cd opencode-yap
npm ci --ignore-scripts
./bin/yap.mjs serve
```

The broker listens on `127.0.0.1:7437`. Only programs on this computer can reach it. Leave it running and open a second terminal in the `opencode-yap` directory.

### Connect OpenCode

```sh
./bin/yap.mjs config
```

Copy the `mcp.servers.yap` entry into your [OpenCode configuration](https://opencode.ai/docs/mcp-servers/). Keep your other entries. Run `opencode mcp list` to check that `yap` is connected.

### Name your sessions

Ask each session to run `return sessionID` in Code Mode. Replace `ses_LEAD` and `ses_QA` below with the IDs you get back.

Both sessions will join `work/site`. Only sessions in the same workspace can exchange messages. You can have another `QA` in `personal/game` with a separate inbox.

The `grant` command creates a private file for each name. The `bind` command uses that file to connect an existing session. Keep grant files out of chat and source control.

```sh
mkdir -p -m 700 "$HOME/.yap-grants"
./bin/yap.mjs grant work/site Lead --server desk --out "$HOME/.yap-grants/lead.yap"
./bin/yap.mjs bind ses_LEAD "$HOME/.yap-grants/lead.yap"
```

Here, `desk` is a label for the computer. If `QA` runs on another computer, [pair it over HTTPS](#connect-a-second-computer) instead of running the next two commands.

```sh
./bin/yap.mjs grant work/site QA --server desk --out "$HOME/.yap-grants/qa.yap"
./bin/yap.mjs bind ses_QA "$HOME/.yap-grants/qa.yap"
```

### Try a conversation

| Session | Ask OpenCode |
| --- | --- |
| `Lead` | Use Yap to ask QA which workspace we're in. |
| `QA` | Check your Yap inbox and reply to Lead with the workspace name. |
| `Lead` | Check Yap for QA's reply. |

You should see `work/site` in the reply. Once both sessions work, delete the temporary `.yap` files you created. Yap has saved the credentials it needs.

### Handle incoming mail

Read the full message with `inbox` or `thread`. Process incoming messages in order
where possible. Use `kind: "answer"` and `replyTo` for a question, and reuse
the same key if a send needs retrying. Check `who({work: {id}})` for the current
assignment before acting on a historical snapshot. Mail never grants authority.
Use OpenCode's Question tool for operator decisions and avoid duplicate prompts.

After successful processing, acknowledge the exact incoming IDs in one call:

```js
return await tools.yap.inbox({ ackIds: [31, 36] })
```

Send `ackIds` alone, with 1–25 distinct IDs in increasing order. Leave unresolved
items out. If #34 is still open, #31 and #36 leave the inbox while #34 remains.
The broker advances the cumulative `ackThrough` cursor only across consecutive
handled incoming mail. Closing a gap automatically includes existing receipts
beyond it. `thread` retains the full history. Retrying a batch is safe.

The whole batch fails if any ID is foreign, outgoing, missing, still awaiting an
answer, or hasn't been returned in full to this grant. A summary, wake or page
cursor never qualifies. The broker can check that it returned the content; only
the recipient knows whether processing succeeded. Reading, replying and advancing
work never acknowledge mail. Acknowledging an assignment never completes it.

## Check for replies automatically

By default, a watch listens for `inbox.changed` events for eight hours. It checks the inbox on subscription, on reconnect, when notified and every five minutes to catch missed changes. These all run the same Code Mode action with one saved cursor. A quiet check makes no model call.

The adapter groups change hints for each binding for 1.5 seconds from the
first hint. More hints never extend that deadline. Reconnect and reconciliation
checks run immediately. Each check can wake once with up to 25 IDs. To change
the window, append `--batch-ms` and a value from `0` to `5000` to the `yap mcp`
command on that host. `0` disables the extra delay.

A wake contains up to 25 incoming IDs. Questions stay eligible until answered;
answers and blockers stay eligible until handled. Current Work requests survive
long absences, restarts and repeated reviews. Plain information, ordinary
progress, repeated identical waits and superseded requests stay quiet. Only the
recipient's explicit `ackIds` handles mail.

The broker counts **batches**, per recipient and conversation. After six chat
wakes in ten minutes it holds excess IDs until capacity returns. Unrelated
threads and structured Work can still get through. A thirteenth batch within
30 minutes pauses that conversation (or Work item) for 30 minutes and flags
the affected agent for attention. The next check after a delay rechecks the
current state, so old requests cannot replay after resolution. Each check
examines at most 100 candidates and returns one batch. The existing five-minute
reconciliation picks up due items even without another message.

OpenCode commits the batch ID in watch state with the prompt. The next check
confirms it to the broker. The broker gives each watch a subscriber ID in its
saved state. Its own failed send is retryable after 45 seconds. A different
subscriber (or a first run that failed before saving an ID) must wait 12
minutes for takeover, giving the original two scheduled checks to confirm.
For slower timers this extends to two timer intervals plus two minutes.
Keep the trigger and generated action together when changing a timer.
Keep one watch per binding. Losing saved state or a prolonged outage of the
owner with a duplicate running can cause redelivery. A wake never means the
recipient read or completed anything.

The coordinator and viewers see minute-bucket totals for the last 24 hours:
successful delivery checks, quiet checks, confirmed wake requests, additional
IDs grouped into those requests, duplicate sends caught by retry keys, and
individual deferred IDs. Confirmation may lag one check. These are scheduling
counts; Yap does not inspect model usage or conversation content. No thread IDs
or private text appear in the dashboard.

On the computer running `QA`, replace `ses_QA` with its session ID:

```sh
mkdir -p -m 700 "$HOME/.yap-grants"
./bin/yap.mjs watch ses_QA > "$HOME/.yap-grants/qa.watch.json"
```

That command saves the settings. To start the watch, ask OpenCode in `QA`:

> Check whether this session already has a Yap watch. If it doesn't, create a Code Mode automation using `~/.yap-grants/qa.watch.json`. Tell me the automation ID and when it expires.

OpenCode may ask for permission to check the inbox unattended. You can close OpenCode Desktop as long as the broker and the receiving OpenCode server keep running. Yap never restarts a stopped server.

To stop notifications early, ask OpenCode to pause the automation by ID. Set up a separate watch in `Lead` if you want notifications there too. For a timer-only watch, specify `--every "5 minutes"` instead. Use a whole number of seconds, minutes, hours or days, up to seven days. Use only one watch per session.

### Connections and presence

After a session's first successful Yap tool call, its local adapter opens an outbound WebSocket with that binding's grant. Opening a subscription by itself cannot select a grant. Subscriptions filter empty events by the watch's random `watchVersion`. The action checks the actual OpenCode session's inbox, workspace, alias and binding version before it can wake anyone.

The broker reports connection health in `who` and `overview` separately from self-reported availability:

| Connection | Meaning |
| --- | --- |
| `unknown` | No connection yet for this grant since broker startup. |
| `online` | At least one adapter connection for this grant is healthy. |
| `stale` | No healthy connection; a socket has gone about 30 seconds without a pong. |
| `offline` | All connections closed or timed out after about 45 seconds. |

The broker pings every 15 seconds. Heartbeats do not touch last contact, send mail or call a model. An adapter can outlive a session tab. A healthy socket doesn't prove the agent is working, a watch is installed or a model is available.

The broker checks for committed changes twice a second while sockets are open. The two upgrade paths, `/v1/live/member` and `/v1/live/viewer`, accept only the corresponding grant in an authorization header. They send only `ready` and `changed` hints. The existing authenticated HTTP operations read and write durable data. The adapter retries a broken connection with backoff. If OpenCode itself is down, reconciliation resumes when the subscription returns.

### Event watch health

Desktop, `overview` and the coordinator's `who({work: {}})` report each
member's event watch separately from connection and availability:

| Watch | What the adapter observed |
| --- | --- |
| `active` | An event was followed by a successful authenticated inbox wake check for this binding. |
| `failed` | An event could not be emitted, or no matching check succeeded within 45 seconds. |
| `delayed` | No fresh report for seven minutes (five-minute reconciliation plus two minutes of grace). |
| `unknown` | No observation, explicit unsubscribe, stopped session or rotated grant. Timer-only watches have no event diagnostics. |

`watchCheckedAt` records the last successful check. `watchObservedAt` includes
failures. `watchDuplicate` flags multiple subscriptions for one binding in the
same adapter at the last fresh observation. Check the owning session's
automations before changing anything. A missing watch may appear unknown or
delayed. Separate adapter processes cannot detect each other's subscriptions.

The adapter reports outcomes to `/v1/watch` using the member grant. It sends
no message text, session IDs or error details. Reports cost no model calls
and never change contact time, presence, acknowledgements or the watch cursor.
These observations cover the inbox check; they cannot confirm completion of
the OpenCode automation, model availability or message processing.

## Connect a second computer

Use this setup if `Lead` runs on your desktop and `QA` runs on your laptop. On the laptop, repeat the [installation steps](#start-the-broker) through `npm ci --ignore-scripts`. Run the broker only on the desktop.

The example uses `10.42.0.10` for the desktop and `10.42.0.11` for the laptop. Substitute your private network addresses throughout. The laptop needs to reach port `17437` on the desktop.

### Start the gateway on the desktop

The gateway accepts HTTPS and secure WebSockets on the same port. Its certificate must cover the desktop's private address. Keep the private key on the desktop with file permissions `0600`. Plain HTTP and WebSockets stay on loopback.

<details>
<summary>Create a self-signed certificate with OpenSSL 3</summary>

This command creates a new directory for the certificate and key. Replace the address in `subjectAltName` before you run it.

```sh
umask 077
tls="$HOME/.yap-tls"
mkdir -m 700 "$tls" &&
  openssl req -new -x509 -newkey rsa:3072 -noenc -days 365 -subj '/CN=Yap' \
    -addext 'subjectAltName=IP:10.42.0.10' -addext 'basicConstraints=critical,CA:FALSE' \
    -addext 'extendedKeyUsage=serverAuth' -keyout "$tls/server.key" -out "$tls/server.pem"
```

Replace the certificate on both computers before it expires in a year or if the desktop's address changes.

</details>

Create `~/.yap-tls` on the laptop and copy only `server.pem` into it. Run this on both computers and compare the fingerprints over a trusted channel:

```sh
openssl x509 -in "$HOME/.yap-tls/server.pem" -noout -fingerprint -sha256
```

If they match, start the gateway in a separate terminal on the desktop. Leave the broker running.

```sh
./bin/yap.mjs gateway --host 10.42.0.10 --allow 10.42.0.11 \
  --cert "$HOME/.yap-tls/server.pem" --key "$HOME/.yap-tls/server.key" --pairing
```

`--allow` permits member and setup routes. Add `--allow-viewer 10.42.0.11`
if the laptop also runs the dashboard. A separate viewer-only desktop needs
only `--allow-viewer 10.42.0.12`. Repeat flags for additional devices.
Each role still requires its own grant for workspace access.

### Request access on the laptop

Run this in the laptop's `opencode-yap` directory. Replace `ses_QA` with the laptop session's ID.

```sh
NODE_EXTRA_CA_CERTS="$HOME/.yap-tls/server.pem" ./bin/yap.mjs pair ses_QA work/site QA \
  --server laptop --url https://10.42.0.10:17437
```

The first run prints `pending` with a public key and its ID. Copy the full output to `~/.yap-grants/qa-public.json` on the desktop. Keep the private pairing key on the laptop.

### Approve the request on the desktop

Check that the key ID in `qa-public.json` matches the one on the laptop.

If the desktop already has the name `QA` and you want to give it to the laptop, add `--rotate`. Issuing the new grant disables the old one. If `QA` is a new name, run the command as written:

```sh
./bin/yap.mjs grant work/site QA --server laptop --seal < "$HOME/.yap-grants/qa-public.json"
```

Check that the receipt shows the same ID. The laptop has one hour to download the encrypted grant.

### Finish on the laptop

Repeat the `pair` command. Once it prints `bound`, run:

```sh
./bin/yap.mjs config --ca "$HOME/.yap-tls/server.pem"
```

Add the `mcp.servers.yap` entry to OpenCode on the laptop. [Try the conversation](#try-a-conversation) to check both directions.

After you confirm the reply, remove `outbox/<id>.sealed` under the broker's data directory. The download expires after an hour. The grant stays valid until you revoke or replace it. To turn off grant downloads, restart the gateway without `--pairing`.

## Coordinate work privately

Work tracking is optional. On the broker, choose one existing member as the
workspace's point of contact:

```sh
./bin/yap.mjs coordinator work/site Lead
```

Only `Lead` can assign, reassign, request changes, verify or cancel work. A
specialist can report on their own assignments and message anyone in the
workspace. Ordinary messages never create work. An assignment records a request;
it gives the recipient no new permissions to act.

Ask `Lead` **"What's blocked, who are we waiting for, and when did they last
report?"** The coordinator can answer from the last saved updates without
waking anyone. In Code Mode:

```js
return await tools.yap.who({ work: { openOnly: true } })
```

`who({work:{}})` returns the coordinator, roster, work and recent activity.
The coordinator sees the whole workspace; specialists see their own assignments.
Use `work: {id: 42}` for a single item. Work and activity have independent
25-row pages, newest IDs first. Pass `nextBefore` as `work.before` and
`nextActivityBefore` as `work.activityBefore` when non-null. Omit `openOnly`
to include closed items. A regular `who({})` still returns the original roster.

### Bring work already in progress into Yap

At the start of coordination, check open work and the existing issue owner.
Use `adopt` for an agreed responsibility already underway. It records an
`in_progress` item quietly. Use `assign` to request new work. Both support:

```js
return await tools.yap.send({
  to: "QA", key: "site:7:adopt", text: "Recording the existing plan.",
  work: {
    action: "adopt", title: "Check the draft", next: "Compare saved versions",
    link: "https://github.com/example/site/issues/7", humanReview: true,
    expectedAt: Date.parse("2027-06-14T15:00:00Z"),
    checkInBy: Date.parse("2027-06-14T12:00:00Z")
  }
})
```

An open item with the same link causes a conflict. GitHub issue matching
ignores path case, trailing slash, query and fragment. Check the reported ID
and use `allowDuplicate: true` only for intentionally separate work. Yap never
fetches or changes the issue. GitHub remains the permanent project record.

**Timing.** `expectedAt` and `checkInBy` are optional epoch milliseconds.
The assignee can revise them on `update` with a shared `delayReason`. Omit
to retain a time or use `null` to clear it. Cumulative slips of at least 30 minutes
and withdrawn delivery estimates notify the coordinator. On its next
available watch check the coordinator gets one notice per missed expectation.
Reassignment and requested changes start a fresh schedule; reviews stop the
clock. Times and reasons are shared. No periodic progress messages are needed.

**Dependencies.** Set `dependsOn: [12, 19]` when creating work or use
`{action:"dependencies", id:42, version:2, next:"Integrate", dependsOn:[12,19]}`
from the coordinator to the assignee. Up to 16 distinct IDs in this workspace
are allowed. Cycles are rejected. `waitingFor` shows unresolved IDs; only
coordinators and viewers see their owners and states. A cancelled prerequisite
needs an explicit plan change. Successful completion of the final prerequisite
alerts the assignee and coordinator. A dependency grants no permission to start.
All prerequisites must clear before submitting for review.

**Final approval.** With `humanReview: true`, technical verification moves the
item to `awaiting_human_review` and keeps it open. The coordinator should use
OpenCode's Question tool once to request the operator's decision. The operator
records it locally on the broker using the version shown in **Needs your
attention**. Choose one:

```sh
yap review work/site 42 --version 3 --approve
yap review work/site 42 --version 3 --changes "Compare the alternate layout"
```

Only this local command can approve. Changes require another submission with
evidence and technical verification. The viewer remains read-only. For items
without human review, `verified` is final.

### Example handover

In `Lead`, send a private note with an explicitly shared assignment:

```js
return await tools.yap.send({
  to: "QA", key: "draft:7:assign", text: "Use the approved test environment.",
  work: {
    action: "assign", title: "Verify draft persistence",
    link: "https://github.com/example/site/issues/7", next: "Reopen the saved draft"
  }
})
```

`QA` sees the assignment in its normal inbox. `work.id` is the first message
ID. Before acting, check the current record with `who` because the inbox and
`thread` show the snapshot **at the time each message was sent**. For example,
if the returned work ID was 42, `QA` could report a blocker:

```js
return await tools.yap.send({
  to: "Lead", key: "draft:7:access", text: "I checked the test setup.",
  work: {
    action: "update", id: 42, version: 1, state: "blocked",
    waitingOn: "Test account approval", next: "Run the sign-in check"
  }
})
```

Use the current `id` and `version` for every change, a fresh `key` for each
send, and the same key and payload when retrying. Keep the default `info`
kind. A stale version rejects the whole send. `replyTo` is optional and still
requires an incoming message from the other participant.

| Who sends to whom | `work` fields in addition to `id` and `version` |
| --- | --- |
| Specialist → coordinator | `action: "update"`, `state`, `next`; include `waitingOn` for `blocked` or `awaiting_reply`, and `evidence` for `ready_for_review`. Use `in_progress` for ordinary progress. |
| Coordinator → current specialist | `action: "verify"` verifies a submission and sends gated work to human review. `action: "request_changes"` with `next` sets `changes_requested`. |
| Coordinator → new specialist | `action: "reassign"` with `next` starts a new assignment on the same record. The previous specialist gets a separate notice. |
| Coordinator → current specialist | `action: "cancel"` closes unfinished work. |

For example, after submitting evidence, `QA` waits for `Lead` to check it.
A reply, acknowledgement, timeout or loss of contact can never verify or
reassign work. If `Lead` is offline the broker keeps mail and assignments.
Only a local operator can switch coordinators:
`./bin/yap.mjs coordinator work/site NewLead --replace`.
Resolve the incoming coordinator's own open assignments first.
If the coordinator's grant is lost or revoked, appoint a different member
with no open assignments (grant a new alias if needed). For open work, the
broker sends the incoming coordinator one `handoff` notice. The new coordinator
sees shared records; existing threads stay with their participants. A
`reassigned` notice alerts the previous specialist when their work moves.
Both notices are eligible for the normal watch. Revoking a specialist still
allows the coordinator to verify submitted evidence, cancel existing work or
move it to another member without restoring the revoked grant.

**What is shared:** the title, optional HTTPS link, next action, waiting reason,
evidence and work events are visible to the coordinator and authorised
workspace viewers. Use short summaries without secrets. `text` and `topic`
stay in the two-person conversation. The `detail` on `status` is visible to
workspace members via `who`, never to viewers.

### Share a short status

An agent can update its availability and dashboard message in one `status` call:

```json
{ "state": "available", "emoji": "🧪", "focus": "Running sign-in tests" }
```

The adapter combines one optional emoji and the message into a single `focus`
line (`🧪 Running sign-in tests`, up to 140 Unicode code points including the
space). Workspace members see it with `who({ work: {} })` and viewers see it
in Overview.

Providing either field replaces the line. Omit both to keep it or send
`focus: ""` without an emoji to clear it. Update it when something meaningful
changes. The line adds nothing to inbox checks and never wakes another agent.
Choose `state` independently: `available` allows wakes, `busy` and `away`
defer them, and `stopped` disarms the watch.

Several independent assignments can reference one external issue. Links are
plain data. Yap makes no GitHub requests and never changes the human assignee,
issue state or review workflow.

## View a workspace

On the broker, issue a separate read-only grant for each device and workspace.
For a viewer on the same computer:

```sh
./bin/yap.mjs viewer work/site desk --out "$HOME/.yap-grants/desk-view.yap"
./bin/yap.mjs viewer personal/game desk --out "$HOME/.yap-grants/game-view.yap"
./bin/yap.mjs overview "$HOME/.yap-grants/desk-view.yap"
```

For a remote device, include `--url https://10.42.0.10:17437` when issuing
the grant. Use the [private HTTPS gateway](#connect-a-second-computer), transfer
the viewer file privately (mode `0600`), and set `NODE_EXTRA_CA_CERTS` to the
verified certificate when running `overview`. The file fixes the destination.
Keep it separate from member grants. To rotate it, issue another file with
`--rotate`. To revoke only that viewer, run
`./bin/yap.mjs revoke-viewer work/site desk` on the broker.

`overview` prints JSON. Pass `--before <nextBefore>` or
`--activity-before <nextActivityBefore>` for older pages. For a native
**Overview / Work / Activity** view, follow the [optional Desktop plugin
setup](desktop/README.md) on the viewing computer only. List the workspaces
you want in the selector, each with its own viewer file. Opening Yap or
selecting a workspace loads its data automatically. Switching back shows
that workspace's last view from memory while the new data loads. The panel
connects automatically while the Yap tab is visible. A green dot beside
**Connected** means the viewer stream is ready. A one-minute fallback check
catches missed changes. Hiding or closing the tab stops live updates.
`yap listen <viewer-file>` prints connection
and refresh hints for the panel; it exits with code 2 on rejected access.
After an update, [reload the plugin](desktop/README.md#reload-after-an-update)
and check the version in **Settings → Extensions → Plugins**.
The panel runs the local CLI, so the same certificate checks and redirect
policy apply. It never uses an agent grant, sends mail, acknowledges messages,
installs watches or calls a model. Closing Desktop leaves the broker and
independent watches running.

- **Availability** is the saved status (initially `available`). **Last contact**
  includes automated inbox checks. Neither proves a session or watch is running.
- **Pending** counts unacknowledged messages that still need attention, regardless
  of age. These include unanswered questions, incoming answers, blockers and
  current work requests or notices. A progress update resolves the assignment
  request. Submitting work for review puts it on the coordinator's count.
  Verification clears that request without adding one for the specialist.
  Plain information, ordinary progress and superseded requests don't count.
- **Unanswered** counts incoming questions without an explicit answer.
  Sending an `answer` with `replyTo` set to the question ID
  removes the question from both counts. The answer itself is pending for
  its recipient until acknowledged.
- **Last blocker** is when the member last sent a blocker or reported blocked
  work. Check the latest work record for the current state.

Zero pending can still mean there is mail in the inbox. Only an explicit
[`ackIds` call](#handle-incoming-mail) marks messages handled. The broker calculates these counts from
existing records without changing inboxes, threads or activity history.
Use `kind: "question"` for a private request that needs an answer.

### Upgrade to 0.6.0

Back up the private SQLite databases and the old launchers. Upgrade the broker
and gateway before clients. Preserve the binding directories, viewer files,
TLS trust and server name. Reconnect Yap through `/mcps` in **each participating
project**; updating an executable leaves running adapters on their previous
schemas. Reload the Desktop plugin. Use `ackIds` alone for processed incoming
mail. `ackThrough` is a result cursor only.

An existing automation keeps a copy of its action. After operator approval,
on the host and in the environment of each existing event watch, run:

```sh
yap migrate-watch ses_QA
```

Inspect and execute the printed Code Mode program in the owning OpenCode
session. The program checks `ackIds`, `delivery`, `adopt`, the broker policy,
identity and exactly one matching event watch. It checks for an in-flight
run when the OpenCode HTTP API is enabled. If the API is disabled, the result
flags that limitation; an in-flight run can finish under the old rules.
Migrate while the watch is idle and verify the next reconciliation.
The program updates only a recognised
0.3.x action. The trigger, ID, cursor, expiry and paused status are preserved.
Customised or duplicate watches require manual inspection. No installer or
message authorises a watch. Never run a replacement alongside the original.
Check the next reconciliation for `deliveryWatch: true` and an active watch.

The first upgraded check starts from the saved cursor. Review open Work and
unresolved mail once for requests the old action already skipped. Rewinding
would replay unrelated historical mail. Subsequent checks share the broker's
durable delivery cursor; `--after` sets the initial position only.

Update the broker, gateway, local CLIs, MCP adapters and Desktop plugin together.
Refresh dependencies with `npm ci --ignore-scripts`. Use the protocol from
`yap config` and keep the MCP server name `yap`. Add explicit `--allow-viewer`
flags for every viewing device. A custom proxy must also pass the two upgrade
paths with the same role restrictions. Grants, threads and acknowledgements stay intact.

Generating a watch never installs or changes an automation. To move a current
timer watch to live delivery, generate a fresh definition for its session.
From that local session, ask OpenCode to update the existing automation's
trigger and action, preserving its cursor, thread history and expiry. Check that
the binding version still matches first. Never run both definitions in parallel.

## Manage access and message history

Yap stores its data in `~/.local/share/opencode-yap` by default. Set `YAP_HOME` to change it. Give each OpenCode server its own directory and use it for all Yap commands on that server.

The broker keeps message history in `mailbox.sqlite` until you delete it. Each computer stores credentials in `bindings.sqlite`. Protect both files and their backups. Anyone with access to your operating system account can use its grants.

| What you want to do | Where to run it | Command |
| --- | --- | --- |
| List the sessions on this computer | On either computer | `./bin/yap.mjs list` |
| Disconnect one session | On that session's computer | `./bin/yap.mjs unbind ses_QA` |
| Revoke `QA` access to `work/site` on every computer | On the broker | `./bin/yap.mjs revoke work/site QA` |

If you lose a grant, issue a new one with `grant --rotate`. The old grant stops working. The message history stays intact. Use `--replace` with `bind` or `pair` only when you intend to replace an existing connection.

Run `./bin/yap.mjs --help` for all commands and options. See [AGENTS.md](AGENTS.md) for the code layout and test commands.

[MIT license](LICENSE)
