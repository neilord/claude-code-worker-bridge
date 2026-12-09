# worker-bridge (bundle)

Installs the whole Worker Bridge with one command. This plugin has no code of
its own: it declares the `codex`, `agy` and `conductor` plugins as
dependencies, and Claude Code installs and enables them with it.

```sh
claude plugin install worker-bridge --marketplace neilord/claude-code-worker-bridge --scope user
```

See the [main README](../../README.md) for requirements, updates and options.
