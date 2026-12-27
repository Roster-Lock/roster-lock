# @roster-lock/example-utils

Helpers shared by the examples' integration scripts (`examples/*/integration`).
Private, never published.

## `@roster-lock/example-utils/integration`

### Starting an example's services

Each example describes its services once, as a `StackDefinition` in its
`integration/src/services.ts`. Each service has its docker-compose service
name, host port, health path, environment, and how it runs locally (`tsx` for
the Node services, `wrangler dev` for the Workers). Three ways to use it:

- `startServicesCli(stack)` is the `start-services` script. It starts the
  stack, registers the matchmaker, prints the URLs and runs until Ctrl+C.
  Ctrl+C twice skips the graceful shutdown. Flags: `--docker`,
  `--relay single-host|cloudflare`, `--quiet`.
- `launchServices(stack, options)` is for scripts that own the services for
  one run (`run.ts`, the Playwright spec). You can call its `stop()` at any
  point, including mid-startup.
- `assertServicesUp(stack)` is for scripts that expect `start-services` to be
  running in another terminal (`run-game`).

How it behaves:

- **Modes.** `local` (the default) runs each service as a process, which is
  quick to start. `docker` runs `docker compose up --build` with the
  example's `docker-compose.yaml` and runs `docker compose down` on stop.
- **Relay.** In local mode the relay is `core/relay-server/single-host` by
  default, or `core/relay-server/cloudflare` under wrangler dev
  (`--relay cloudflare`). Docker always builds the cloudflare one.
- **Environment.** Docker mode uses the environment in the example's
  `docker-compose.yaml`, so the compose file also runs on its own with
  `docker compose up --build`. Each service's `env` in the definition is
  for local mode only. There every service is on localhost, so URLs come
  from `ctx.url(name)`. Everything else (api keys, signing keys, admin
  logins) usually comes from the same `services/env-vars/*.env` files the
  compose file loads, via `loadEnvFiles`.
- **Registration.** [`docker/register-matchmaker.mjs`](docker/register-matchmaker.mjs)
  registers the matchmaker with the relay. It has no dependencies, so it
  runs on a stock `node:22-slim` image:
  - In docker mode it's the compose file's one-shot `register-matchmaker`
    service. start-services runs it with `docker compose run`, because
    `up --wait` counts a container that exits, even with code 0, as a failure.
  - In local mode it runs directly, with the environment from the stack's
    `register`.
  - godot leaves `register` out, because its matchmaker registers itself.
- **Fresh state.** Local services persist into a temp folder (wrangler's
  `--persist-to`, matchmaker key files) that's removed on stop.
- **Safety checks.** Startup fails if a port is already taken. If a service
  exits after startup, the rest are stopped.

`relayService(...)` is the relay definition the examples share.

### Everything else

- `ProcessGroup`, `runToCompletion`, `waitForHttpOk`, `cleanSpawnEnv`: child
  processes and temp folders for one CLI run.
- `parseEnvFile`, `loadEnvFiles`, `requireEnv`, `writeEnvFile`: env files.
