# Yap

Yap lets [OpenCode](https://opencode.ai/) sessions send each other private messages, even when they run on different computers.

Say you write code on your desktop and test it on your laptop. You name the laptop session `QA`. After you fix a bug, you can ask OpenCode on your desktop:

> Ask QA on Yap whether the draft still opens after signing out and back in.

When `QA` checks its inbox, it can reply in the same thread. Only the two participants can read that thread through Yap. Each session keeps its own chat history and permissions.

You run a small mailbox server called the broker. It stores messages while the recipient is offline. You can ask OpenCode to check for replies or [have it check automatically](#check-for-replies-automatically).

## Send your first message

You'll need Node.js 24 or later, npm and two existing sessions in OpenCode v2. This example names the sessions `Lead` and `QA`. You can try it on one computer.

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

## Check for replies automatically

By default, a watch checks one inbox every five minutes for eight hours. A watch can wake the model for unanswered questions, answers and blockers from the last hour. It also checks for current assignments, requests for changes, blockers, waits, review submissions and cancellations. Ordinary progress, verification and plain informational messages stay quiet. A wake contains message IDs only. Older mail stays in the inbox.

On the computer running `QA`, replace `ses_QA` with its session ID:

```sh
mkdir -p -m 700 "$HOME/.yap-grants"
./bin/yap.mjs watch ses_QA > "$HOME/.yap-grants/qa.watch.json"
```

That command saves the settings. To start the watch, ask OpenCode in `QA`:

> Check whether this session already has a Yap watch. If it doesn't, create a Code Mode automation using `~/.yap-grants/qa.watch.json`. Tell me the automation ID and when it expires.

OpenCode may ask for permission to check the inbox unattended. You can close OpenCode Desktop as long as the broker and the receiving OpenCode server keep running. Yap never restarts a stopped server.

To stop notifications early, ask OpenCode to pause the automation by ID. Set up a separate watch in `Lead` if you want notifications there too.

## Connect a second computer

Use this setup if `Lead` runs on your desktop and `QA` runs on your laptop. On the laptop, repeat the [installation steps](#start-the-broker) through `npm ci --ignore-scripts`. Run the broker only on the desktop.

The example uses `10.42.0.10` for the desktop and `10.42.0.11` for the laptop. Substitute your private network addresses throughout. The laptop needs to reach port `17437` on the desktop.

### Start the gateway on the desktop

The gateway accepts HTTPS connections from the addresses you allow. Its certificate must cover the desktop's private address. Keep the private key on the desktop with file permissions `0600`.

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
| Coordinator → current specialist | `action: "verify"` closes a submitted review. `action: "request_changes"` with `next` returns it to `in_progress`. |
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
stay in the two-person conversation. An optional `focus` on `status` shares
a short description with the workspace and viewers; omit it to keep the last
focus or send `focus: ""` to clear it. The existing `detail` is visible to
workspace members via `who`, never to viewers.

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
that workspace's last view from memory while the new data loads. Press
**Refresh** for an immediate update. **Auto-refresh every minute** repeats
the check only while the Yap tab is visible and stops when you close it.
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
- **Unanswered** counts incoming questions without an explicit answer, even
  after acknowledgement. Sending an `answer` with `replyTo` set to the question ID
  removes the question from both counts. The answer itself is pending for
  its recipient until acknowledged.
- **Last blocker** is when the member last sent a blocker or reported blocked
  work. Check the latest work record for the current state. A watch's status
  is unknown to the broker.

Zero pending can still mean there is mail in the inbox. Only an explicit
`ackThrough` marks messages handled. The broker calculates these counts from
existing records without changing inboxes, threads or activity history.
Use `kind: "question"` for a private request that needs an answer.

Upgrade the broker and gateway before using these features, and update the
participating adapters to send work. The broker adds tables when it starts;
existing grants, threads, retry keys and acknowledgements are retained.
Previously generated watches keep their original rules. To receive work
notifications, replace them explicitly with newly generated definitions.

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
