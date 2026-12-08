# Isolated diagnostic fault lab

This Compose project contains a small Node fixture app, SSH read-only probe, MySQL, PostgreSQL and Redis. Only the scenario-control/app port (18080) and SSH port (22222) are bound to loopback. The database containers are reachable only inside the Compose sandbox network.

The sidecar generates random per-lab credentials, stores them through the OS secret store, and holds copies only in the Node process while Compose runs. The authenticated control API accepts an allowlisted scenario ID and supports injection, status and reset. It never accepts arbitrary shell commands.

Run from the Ops Desk UI for secret provisioning. CLI operation requires temporary credentials supplied through environment variables:

```sh
DB_PASSWORD=... REDIS_PASSWORD=... SSH_PASSWORD=... CONTROL_TOKEN=... docker compose -p codeai-ops-diagnostic-lab -f compose.yaml up -d --build
```

`docker compose ... down` preserves test volumes. `docker compose ... down -v` deletes the environment data volumes. Do not use a generic `docker compose down` from another project directory.
