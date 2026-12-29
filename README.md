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

By default, a watch checks one inbox every five minutes for eight hours. OpenCode calls the model only for unanswered questions, answers and blockers that arrived in the last hour. Older mail and informational messages stay in the inbox for you to read.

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
