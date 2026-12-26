# Contributing to RCT Power Storage for Homey

This is an independent integration, not an Athom repository. For setup and usage see [README](README.md). For confidential reports use [Security](SECURITY.md), never a public issue.

## Report a bug or propose a change

Search [issues](https://github.com/Baumus/com.baumus.rctpowerstorage/issues) first. Include app and Homey versions, device type, expected vs actual behaviour and minimal reproduction steps. Use synthetic data; remove addresses, identifiers, household telemetry and credentials. Discuss broad changes before implementing them. Focused pull requests are welcome.

## Work locally

Start at the repository root with Git, Node.js 22, npm and the Homey CLI (tested CLI: 4.6.4). Review dependency and submodule changes before running code. Use an isolated environment without credentials or access to physical devices.

    git submodule update --init --recursive
    npm ci --ignore-scripts
    npm test -- --runInBand
    npm run build
    homey app validate --level publish
    npm run verify:homey

Expect passing source tests, successful compilation, a valid app and both runtime libraries loadable from the fresh package. Publish-level validation does not upload the app. Run npm run lint and compare with the base revision; do not introduce new findings. See [testing](TESTING.md) and the [change map](AGENTS.md).

## Homey requirements and review

Follow the current [Homey development guide](https://apps.developer.homey.app/), [Apps SDK v3](https://apps-sdk-v3.developer.homey.app/) and [App Store guidelines](https://apps.developer.homey.app/app-store/guidelines). Check the manifest compatibility floor and preserve device IDs, capability types, Flow arguments, settings and stored data or supply a tested migration. CLI validation alone cannot prove compliance.

Keep a PR to one concern. Include the relevant issue, rationale, test commands and results, user impact and recovery steps. Update user-facing text and translations where applicable. Independent review and passing applicable checks are required before merge. Automation may perform authorized steps; a contribution does not authorize deployment.
