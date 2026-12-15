# dsh-profile-patch-sync

A DSH plugin that mirrors selected top-level patch rows from the active profile's `cordis.patch.yml` into other profiles' patch files after a configuration save has taken effect. Typical use: change a custom provider's models under Desktop's **Settings → Models**; the configured profiles receive the same row automatically, with no script and no YAML copying.

## What gets synced

Two rows by default:

| Row id | Content |
|---|---|
| `llm-pi-ai` | pi-ai provider catalog (gateways, models, compat, reasoning) |
| `agent-default-model` | default model for new sessions (written by the model picker) |

The sync unit is the whole top-level `- id: <row>` block: a Cordis patch replaces a row's entire config, so there is no field-level merge. Only the row's `config` and `name` are copied; a top-level `disabled` key is stripped so the source profile's enablement does not land in profiles that deliberately disable rows.

## When it runs

- After any successful configuration reload (`app-boot/config-reload`). A save refused because a home patch or command-line overlay overrides the row does not reload, and does not sync.
- Once when the plugin loads, to catch changes made while this process was stopped.

## Install

The rows you want to mirror must be explicitly present in the **active profile's own** `cordis.patch.yml`; a row still inherited from a bundle has nothing to mirror until that profile overrides it. The Desktop GUI writes only that file.

1. Install into the profile whose settings you edit — `desktop` for the Desktop app, `web` for `dsh web`:

```powershell
dsh plugin --profile <profile> add <absolute-path-to-this-directory>
```

2. The shipped [`cordis.patch.yml`](./cordis.patch.yml) sends the default rows to `headless`. Override the `profile-patch-sync` row (see Configuration) for different recipients or rows, or edit the bundle file before installing. A recipient profile that does not exist is skipped with a warning.
3. Restart that profile's app, save once on the Models page, and check a recipient profile's `cordis.patch.yml`. A recipient with HMR disabled picks the change up on its next start.

## Configuration

Override the `profile-patch-sync` row in the active profile patch to change recipients or rows (a patch replaces the whole config). The shipped default sends both rows to `headless`:

```yaml
- id: profile-patch-sync
  name: 'dsh-profile-patch-sync'
  config:
    targets: [headless]                  # default recipients
    rows:
      - id: llm-pi-ai
      - id: agent-default-model
      - id: tool-subagent                # add any top-level row
        targets: [headless, acp]         # per-row recipients
        includeDisabled: false           # copy a top-level `disabled` too
```

String shorthand: `rows: [llm-pi-ai, agent-default-model]`. Use it for machine-wide preferences; avoid rows that describe one runtime (ports, HMR, session roots, persona).

## Limits

- Only top-level `id` rows: entries under `insert:` groups (MCP servers, preset declarations) and nested `cordis:include` entries are out of scope.
- The row block is copied verbatim; comments above it are not. A missing target profile is skipped with a warning and never created.
- If the target composition lacks the row, DSH warns "patch targets an entry that does not exist" at its startup (for example `subagent-model-selection-settings`, which ships with the web-app bundle). Harmless; drop the row if the noise matters.
- The plugin writes only the listed targets, never the active profile, and never touches credentials (`.credentials.yaml` stays home-level).

## Uninstall

```powershell
dsh plugin --profile desktop remove dsh-profile-patch-sync
```

Rows already synced stay; delete them by hand.

## Development

No runtime dependencies; `node test/smoke.mjs` runs the smoke test. Code changes need a reinstall or a Desktop restart, because the package may be copied into the profile's `node_modules` rather than linked.
