# @mahasamuha/orrery-kit

The SDK behind Orrery workers. A module author extends `OrreryModule` and `OrreryTool`, exports one `defineModule` manifest, and never touches FastMCP. The kit supplies Asterism token verification, scope-filtered tool registration, the error/trace/credential boundary around every tool call, account linking, per-module servers, Valkey-backed credential and worker registries, and graceful shutdown. Private for now.

Documentation: https://mahasamuha.github.io/orrery/ (source in `apps/docs`; `pnpm docs` serves it locally).

- Guide: writing a module, tools, module settings, linking, errors, testing, running a worker (including the environment reference).
- API reference: generated from this package's JSDoc, so fix API docs here, in the code.
- `@mahasamuha/orrery-kit/testing`: the test harness; never import it from production code.
- `orrery-keygen` (bin): generates a module's X25519 seal key; see the guide's "Running a worker" page.
