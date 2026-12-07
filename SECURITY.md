# Security Policy

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Report it privately through GitHub's private vulnerability reporting:

1. Open the repository's **Security** tab on GitHub.
2. Click **Report a vulnerability** (or **Advisories** → **New draft security advisory**).
3. Describe what you found, how to reproduce it, and what an attacker could do.

If private reporting is not available to you, open a regular issue that says **only** "security report — please open a private channel", with **no** technical detail, so we can start a private conversation.

Please do not include exploit details in a public issue, a PR description, a commit message, or a chat message that gets archived publicly.

## What counts as a security issue for this plugin

This plugin narrows which tools a model can see, and lets a hidden tool be called on demand. Things that matter:

| Kind | Example |
| --- | --- |
| **Visibility bypass** | A tool that the user explicitly unticked in the settings page still reaches the model — i.e. the narrowing does not apply where it should. |
| **Fail-open violated** | A narrowing error results in a **partially** narrowed tool list instead of the full list. The plugin's contract is "on any error, keep every tool". |
| **Permission bypass** | `tool_visibility_invoke` executes a tool **without** going through the host's own permission / guard / approval pipeline. |
| **Data exfiltration** | The plugin sends data to a network endpoint, or writes it somewhere the user did not expect. |
| **Secret exposure** | The plugin logs or persists credentials, tokens, or key material. |

**Not** a security issue:

- A tool the plugin **cannot see** (some plugin packages build their tool names at runtime and never expose them in any enumerable list) — the plugin documents this limitation and refuses to guess.
- The statistics file being stale or missing — statistics are display-only and never take part in the decision.
- Narrowing not applying because `narrow: false` is set, or because the user has not ticked anything (everything is resident by default).

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | ✅ |

Older versions are not maintained. Please upgrade to the latest release before reporting.

## Response expectations

- We aim to acknowledge a report within **7 days**.
- We aim to ship a fix or a mitigation plan within **30 days** of confirmation.
- We will credit the reporter in the fix and the release notes unless you prefer to stay anonymous.

## Data this plugin handles

- **Tool call statistics** (tool name, call count, session count) are written to `<DSH_HOME>/storages/dsh-tool-visibility/` on the local machine, for display in the settings page. They are never uploaded.
- **Ownership data** (which package a tool belongs to) is derived by scanning local plugin source code and is cached in the same directory.
- The plugin makes **no network requests** of its own.
