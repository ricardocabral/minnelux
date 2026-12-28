# Contributing to Minnelux

Use [GitHub Issues](https://github.com/ricardocabral/minnelux/issues) for bugs and feature ideas. For bugs, include steps to reproduce, what you expected, and your browser and operating system. Report vulnerabilities privately through the [security policy](SECURITY.md).

Follow the [web client setup](apps/web/README.md#run-locally) or the [importer setup](apps/flickr-import/README.md#self-host-the-importer), then submit a focused pull request with a short description and the checks you ran. For browser changes, include which browsers you tested. Follow the [code of conduct](CODE_OF_CONDUCT.md).

Use synthetic media and metadata in tests and examples. Run `gitleaks git --redact .` with Gitleaks installed before sharing commits.

## Revision compatibility

Keep the shipped [Flickr v1 fixture](apps/web/src/library/fixtures/flickr-v1.json) frozen. To reproduce it, use a scratch checkout of commit `2aa2c35f343875f38a7997cbd787bf678356e26d`, install the Flickr importer dependencies with `npm ci`, and run `node apps/web/src/library/fixtures/generate-flickr-v1.mjs` from that checkout's root. Current writers publish v2.

For publication changes, install dependencies in `apps/web` and `apps/flickr-import` with `npm ci` and run `node --test apps/shared/publication/alternating-writers.test.mjs` from the repository root with Node.js 24 or later. The test starts on the v1 fixture, alternates writers, and checks receipt recovery and a fresh reopen against a synthetic conditional store.

## Frontend security

- Keep live credentials out of source, build configuration, and logs. Keep credentials in memory by default. With **Remember login** enabled, the web client may save one short-lived Google Cloud Storage access token and its connection in IndexedDB. Request the narrowest provider scopes and permissions needed. [Browser storage contract](docs/dev/web-client/SPEC.md#session-and-worker-messages)
- Validate imported data and provider responses at runtime. Render filenames, metadata, and other untrusted values as text. Preserve the deployment's Content Security Policy when adding browser capabilities.
- When adding an npm dependency, commit the lockfile and use `npm ci` in CI so the dependency graph reflects reproducible installs.
