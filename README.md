# Gapmeter

Gapmeter is a trace-first agent kernel built to measure how much harness policy
changes model performance. Its primary artifact is a reproducible
`harness configuration × model` matrix—not another consumer coding-agent UI.

The v0.1 kernel is intentionally small: append-only traces, deterministic
replay, compatible Anthropic and OpenAI engines, workspace-jailed tools, and
swappable tool/context/budget policies.

## Status

Early v0.1 construction. The event and replay contracts are being stabilized
before benchmark results are published.

## Development

Gapmeter targets Bun and strict TypeScript:

```sh
bun install
bun run check
```

If Bun is not installed globally, the same checks can be run with `npx bun`.

## License

MIT
