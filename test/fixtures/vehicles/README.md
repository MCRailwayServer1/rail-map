# Vehicle API fixtures

These fixtures are **synthetic** payloads derived from the External API v1 contract in
`mtr-utilities/docs/external-api.md`. They are not recordings from a live Minecraft server.

- `valid-complete.json`: two vehicles, including a negative full-range signed 64-bit string ID,
  a null route ID, valid car dimensions, and duplicate anchors (direction-unknown vehicle).
- `valid-partial.json`: `partial: true` with a single available car.
- `valid-empty.json`: `partial: false` and zero vehicles (valid empty world snapshot).
- `session-restart.json`: new session after a server/MOD restart.
- `invalid-duplicate.json`: duplicate car index inside one vehicle (must reject the whole snapshot).
