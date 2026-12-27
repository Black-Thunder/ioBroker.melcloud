# AGENTS.md

Instructions for coding agents working on **ioBroker.melcloud** (`iobroker.melcloud`).
Based on the [ioBroker JavaScript template](https://github.com/ioBroker/ioBroker.example/blob/master/JavaScript/AGENTS.md).

Read this file before editing. Check the current implementation and the relevant
ioBroker documentation when in doubt. Keep these instructions aligned with the repository.

## Project

This published adapter connects ioBroker to Mitsubishi Electric MELCloud.
Use CommonJS JavaScript with JSDoc and APIs available in Node.js 22.
TypeScript checks the JavaScript sources without emitting files. There is no build step.

| Path                                     | Responsibility                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------- |
| `main.js`                                | Adapter lifecycle, credentials, connection status, subscriptions and state changes |
| `lib/melcloudPlatform.js`                | MELCloud login, discovery, device management and polling                           |
| `lib/melcloudBaseDevice.js`              | Shared device behavior, objects and states                                         |
| `lib/melcloudAtaDevice.js`               | Air-to-air units (ATA)                                                             |
| `lib/melcloudAtwDevice.js`               | Air-to-water units (ATW)                                                           |
| `lib/melcloudErvDevice.js`               | Energy recovery ventilation units (ERV)                                            |
| `lib/commonDefines.js`                   | Shared constants and definitions                                                   |
| `io-package.json`                        | Adapter metadata, dependencies, native defaults and instance objects               |
| `lib/adapter-config.d.ts`                | Configuration types inferred from `io-package.json`                                |
| `admin/jsonConfig.json`, `admin/i18n/`   | Admin settings and translations                                                    |
| `package.json`, `package-lock.json`      | npm scripts, dependencies and locked versions                                      |
| `test/`                                  | Mocha setup, package checks and js-controller integration tests                    |
| `.github/workflows/test-and-release.yml` | CI and release workflow                                                            |

## Scope and compatibility

- Inspect the working tree first. Preserve unrelated edits and keep changes focused.
  Follow existing formatting, ESLint and Prettier conventions.
- Write code, comments, logs, README entries and commit messages in English.
  Maintain localized documentation in its own language.
- Preserve existing object IDs, hierarchy, types, units, enum values, read/write access
  and command semantics. Scripts, history and visualizations depend on them.
  Discuss breaking changes and migration steps with the user before implementing them.
- Put shared behavior in the base device or platform as appropriate. Check all three
  device families when changing shared code. Keep model-specific capabilities local.
- Avoid unrelated refactoring, formatting, dependency upgrades and framework migrations.
  Keep runtime dependencies in `dependencies` and tooling in `devDependencies`.
  Use npm to update dependencies and keep the lockfile in sync.
- Never weaken checks, skip tests or add type or lint suppressions to hide failures.
- Require explicit user authorization for releases, version changes, edits to
  `common.news`, tags, publication, pushes, history rewrites and external posts
  including issues and pull requests. Preserve the published adapter name.

## MELCloud communication

- Reuse the existing Axios request and session handling. Preserve TLS verification
  by default. Never enable `ignoreSslErrors` automatically to recover from a failure.
- When `melCloudCredentialId` is configured, use the ioBroker credentials manager.
  Report invalid or missing managed credentials. Only use legacy `melCloudEmail`
  and `melCloudPassword` when no credential ID is configured.
  Preserve credential change subscriptions and unsubscribe on shutdown.
- Never expose credentials, session tokens, personal data or raw Axios requests
  and errors in logs, fixtures, documentation or commits. Log sanitized details.
- Respect `enablePolling` and the minimum `pollingInterval` of **5 minutes**.
  Preserve scheduling jitter, avoid overlapping requests and back off on HTTP 429.
  Avoid repeated login attempts and duplicate polling loops after reconnection.
- Keep adapter connectivity (`info.connection`) separate from individual device
  availability. Preserve `deviceOnline` and its inverse `deviceUnreachable`.
  Never infer device removal from a timeout, failed login or incomplete response.
- Use `info` for significant lifecycle events and `debug` for diagnostics.
  Explain failures and possible remedies without repeating errors on every poll.

## ioBroker objects and runtime

- Use the adapter API from `@iobroker/adapter-core`. Use adapter-managed timers,
  handle rejected promises and avoid blocking I/O. Stop polling, cancel timers
  and release subscriptions in `onUnload`. Always invoke the callback exactly once,
  even on cleanup failure. Use `this.terminate()` for adapter termination.
- Derive new IDs from stable device identifiers. Sanitize external ID segments,
  including embedded dots. Create parent devices, channels or folders before
  their children. States are leaves.
- Use `setObjectNotExistsAsync()` for creation and targeted `extendObjectAsync()`
  updates for existing objects. Preserve user settings, names and history.
  When replacing an enum, clear obsolete `common.states` entries before merging.
- Define name, type, specific role, read and write flags for each state.
  Include units, ranges and allowed values where applicable.
- Process only unacknowledged commands (`ack: false`). Publish confirmed values
  with `ack: true`. On rejection, restore the actual device value when known
  or refresh it. Never acknowledge an unverified requested value as successful.
- Avoid redundant writes. Keep commands ordered per device in `main.js`.
  Only cache confirmed values. Equal values still need acknowledgements and
  failed commands must remain retryable.

## Configuration and documentation

- Add settings to `admin/jsonConfig.json` and defaults to `native` in
  `io-package.json`. Check behavior with older configurations and document
  defaults, units and any special meaning of empty or zero values.
  `lib/adapter-config.d.ts` derives the types automatically. Do not duplicate them.
- Prefer managed credentials. For new native secrets, use password fields and
  include the keys in both `encryptedNative` and `protectedNative`.
- Add English labels to `admin/i18n/en.json`. Run `npm run translate` or maintain
  translations manually. Review all 11 language files for missing or untranslated
  entries and preserve placeholders.
- Keep `README.md`, `docs/en/melcloud.md` and `docs/de/melcloud.md` consistent
  when changing supported devices, settings or user-facing behavior.
- For user-visible changes, add one English changelog entry per change under
  `### __WORK IN PROGRESS__` in `README.md`. Create this heading outside the
  placeholder comment above the latest release if absent. Leave versioning
  to the configured release script and retain the manual review step.

## Tests and verification

Run commands from the repository root. In PowerShell, use `npm.cmd` if needed.
Use `npm ci` for a clean dependency installation when required.
After every change to `package-lock.json`, run `npm ci --dry-run` from the
repository root before committing. If it fails, resolve the error and rerun
the check successfully before committing.

| Command                    | Purpose                                                               |
| -------------------------- | --------------------------------------------------------------------- |
| `npm run check`            | Type-check JavaScript and declarations using `tsconfig.check.json`    |
| `npm run lint`             | Run ESLint                                                            |
| `npm run test:js`          | Run Mocha unit tests                                                  |
| `npm run test:package`     | Validate package metadata                                             |
| `npm test`                 | Run both unit and package tests                                       |
| `npm run test:integration` | Start the adapter with a real js-controller using `@iobroker/testing` |

- Add focused `*.test.js` tests alongside the affected code. Follow the Mocha
  setup in `test/mocharc.custom.json` and `test/mocha.setup.js`. Use
  `node:assert/strict` for assertions.
- When updating Mocha, recheck the scoped `glob` and `minimatch` overrides in
  `package.json`. Remove them once the upstream versions pass `npm audit`
  and verify test discovery after a clean `npm ci`.
- Mock MELCloud requests and use synthetic data. Never use real accounts or
  control physical devices in automated tests. Cover failure paths as well as
  successful updates. Add integration checks in `test/integration.js` where useful.
- For code, configuration or dependency changes, run `npm run check`,
  `npm run lint`, `npm test` and `npm run test:integration`. For documentation-only
  changes, verify affected paths, commands, links and formatting.
- For substantial packaging or release changes, also run the repository checker
  with network access from the project root.

    ```sh
    npx @iobroker/repochecker https://github.com/Black-Thunder/ioBroker.melcloud --local
    ```

Report what changed, which checks ran, any failures or skipped checks and
any remaining compatibility risks. Distinguish mocked tests from live validation.

## References

- [Adapter development](https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/adapterdev.md)
- [Best practices](https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/bestpractices.md)
- [State roles](https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/stateroles.md)
- [Object schema](https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/objectsschema.md)
- [jsonConfig](https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/adapterjsonconfig.md)
- [Testing](https://github.com/ioBroker/testing)
- [Repository checker](https://github.com/ioBroker/ioBroker.repochecker)
