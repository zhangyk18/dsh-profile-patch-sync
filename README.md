# dsh-profile-patch-sync

Mirrors selected top-level patch rows from the active profile's `cordis.patch.yml` into other profiles after a successful configuration reload. Typical use: change a custom provider's models under **Settings → Models**; the configured profiles receive the same row automatically.

## What gets synced

Two rows by default:

| Row id | Content |
|---|---|
| `llm-pi-ai` | pi-ai provider catalog (gateways, models, compat, reasoning) |
| `agent-default-model` | default model for new sessions (written by the model picker) |

A Cordis patch replaces a row's entire config, so the sync unit is the whole top-level `- id:` block, with no field-level merge. Only `config` and `name` are copied; a top-level `disabled` key is stripped unless the row sets `includeDisabled: true`.

## Behavior

Runs after any successful configuration reload (`app-boot/config-reload`), and once when the plugin loads. A save refused because a home patch or command-line overlay overrides the row does not reload, so it does not sync.

## Install

Rows to mirror must be explicit in the **active profile's own** `cordis.patch.yml`; inherited rows have nothing to mirror, and the Desktop GUI writes only that file.

1. Install into the profile whose settings you edit (`desktop` for the Desktop app, `web` for `dsh web`):

```powershell
dsh plugin --profile <profile> add <absolute-path-to-this-directory>
```

2. The shipped [`cordis.patch.yml`](./cordis.patch.yml) has no recipients, so nothing syncs until you set `targets` — override the `profile-patch-sync` row (see Configuration) or edit the bundle file before installing. Missing recipient profiles are skipped with a warning.
3. Restart that app, save once in **Settings → Models**, and check a recipient's `cordis.patch.yml`. A recipient without HMR uses the change on its next start.

## Configuration

Override the `profile-patch-sync` row in the active profile patch (a patch replaces the whole config):

```yaml
- id: profile-patch-sync
  name: 'dsh-profile-patch-sync'
  config:
    targets: [headless]                  # example recipients
    rows:
      - id: llm-pi-ai
      - id: agent-default-model
      - id: tool-subagent                # add any top-level row
        targets: [headless, acp]         # per-row recipients
        includeDisabled: false           # copy a top-level `disabled` too
```

`rows` takes ids or objects; string shorthand: `rows: [llm-pi-ai, agent-default-model]`. Use it for machine-wide preferences; avoid rows that describe one runtime (ports, HMR, session roots, persona).

## Limits

- Only top-level `id` rows; `insert:` groups (MCP servers, preset declarations) and nested `cordis:include` entries are out of scope.
- The block is copied verbatim; comments above it are not. Missing target profiles are skipped, never created.
- A row the target composition lacks triggers DSH's "patch targets an entry that does not exist" warning at its startup (for example `subagent-model-selection-settings`, shipped with the web-app bundle); harmless, drop the row if the noise matters.
- Writes only the listed targets, never the active profile, and never touches credentials (`.credentials.yaml` stays home-level).

## Notes

- Uninstall with `dsh plugin --profile desktop remove dsh-profile-patch-sync`; rows already synced stay and must be deleted by hand.
- No runtime dependencies; `node test/smoke.mjs` runs the smoke test.
- Code changes need a reinstall or an app restart, because the package may be copied into `node_modules` rather than linked.
