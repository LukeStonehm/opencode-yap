# Yap for OpenCode Desktop

This optional [GUI plugin](https://opencode.ai/docs/build/plugins/gui) adds a
read-only **Yap** panel. It needs Desktop plugin contract 1.23, Node.js 24+
and a trusted local copy of the Yap CLI with dependencies installed. Desktop
loads the TypeScript directly. The plugin has no npm dependencies.

## Set up your workspaces

1. On the private gateway, specify `--allow-viewer` for each remote viewing
   device, including computers also listed under `--allow` for agent access.
   [Issue a separate viewer file](../README.md#view-a-workspace) for each
   workspace on this device. Keep each file private (mode `0600`), outside the plugin and all
   projects. Check that `node /opt/yap/bin/yap.mjs overview /home/alex/.yap-grants/desk-view.yap`
   works with your paths. For private HTTPS, set `NODE_EXTRA_CA_CERTS` to the
   verified CA file for this check.
2. Copy this `desktop` directory to a private location outside any checkout,
   for example `/home/alex/.local/share/yap-panel`. Only the operator should
   be able to change it, the CLI or the Node executable. Edit the copy's
   `config.ts` with absolute paths on the computer running Desktop:

   ```ts
   export default {
     node: '/usr/local/bin/node',
     cli: '/opt/yap/bin/yap.mjs',
     workspaces: [
       { workspace: 'work/site', viewer: '/home/alex/.yap-grants/desk-view.yap' },
       {
         workspace: 'personal/game', viewer: '/home/alex/.yap-grants/game-view.yap',
         ca: '/home/alex/.yap-tls/game.pem',
       },
     ],
   };
   ```

   Use exact workspace names in the order you want them displayed. Each entry
   needs a distinct viewer path. Set `ca` only when the connection needs a
   private certificate. Existing single-viewer configs with top-level `viewer`
   and `ca` still work. Replace those fields with `workspaces` to add a selector.
   Never put a token in the plugin or OpenCode config.
   There is no shell expansion of `~` or environment variables.
3. Add the **directory** to `plugins` in your global
   `~/.config/opencode/opencode.json(c)`, preserving existing entries:

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/home/alex/.local/share/yap-panel"]
   }
   ```

4. Check the source location and approve **process** for the trusted copy.
   In Desktop, choose **+ → Yap** in the session side panel. The first
   workspace loads automatically.

## Reload after an update

After replacing the plugin, restarting the preview or editing `config.ts`,
open **Settings → Extensions → Plugins**. On the Yap or Yap Preview row,
choose **… → Reload** and review any new approval prompt. Check the version
at the start of the description below the plugin name.

## Read the panel

- Open Yap or select a **Workspace** to connect automatically. Switching back
  restores that workspace's last snapshot, tab, pages and open details
  immediately while the new data loads.
- A green dot beside **Connected** means the viewer stream is ready.
  **Connecting** and **Reconnecting** have an amber dot. **Offline** has a
  red dot and an explanation. A one-minute check catches missed changes.
  Hiding or closing the tab stops live updates. Returning to a restored tab
  resumes them automatically, even if Desktop skips the focus event. If
  the listener starts silently, Yap tries again after 15 seconds.
  You can use multiple devices independently.
- **Overview** separates the agent adapter's [connection](../README.md#connections-and-presence)
  from reported availability, shared focus and last contact. Automated
  inbox checks count as contact. [Event watch health](../README.md#event-watch-health)
  shows active, delayed, failed or unknown alongside each agent, the last
  successful check when known and a warning for duplicate subscriptions.
  A delayed or failed watch can coexist with an online connection.
  **Pending** counts
  unacknowledged messages that still need attention, regardless of age.
  Informational mail, progress reports, verified receipts and superseded
  requests stay in the inbox without increasing the count. **Unanswered**
  counts questions still awaiting an explicit answer.
- **Needs your attention** lists human approvals and automatic wake pauses.
  **Team attention** highlights overdue items, waits and technical reviews
  independently of the Work page. Delivery totals cover the last 24 hours.
  A confirmed wake counts a scheduled prompt; processing still needs an explicit receipt.
- **Work** lists assignments, adopted items, delivery and check-in times,
  delays, technical verification and outstanding dependencies with their owners.
  Record final decisions with the [local review command](../README.md#bring-work-already-in-progress-into-yap).
  Choose **Details** for evidence and the plain-text link.
  **Activity** shows work events, newest first. Use **Page** to load older
  results or return to the latest page immediately. Work and Activity keep
  separate page positions.
- Each read runs the configured Node executable with the CLI, `overview`,
  viewer file path and optional numeric page arguments. The CLI reads the
  grant and contacts the broker. For live updates, the panel runs `listen`
  with the same viewer file and CA and refreshes on a change hint. The panel
  ignores project options and session
  paths. It has no network or write capabilities and starts no models or watches.

All configured choices are available to the operator from any session in the
window. Changing projects does not change the selection or any agent's binding.
Each window keeps one snapshot per workspace in memory until the plugin reloads
or the window closes. A failed refresh marks existing data **Stale**.
A rejected grant (CLI exit 2) or a workspace
mismatch clears only that workspace's view. A live connection also detects
revocation. After restoring access, reopen the tab or wait for the next check.
Disable Yap in **Settings → Extensions → Plugins** to stop using the panel.
