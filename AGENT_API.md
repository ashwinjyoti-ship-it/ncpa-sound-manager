# Calendar API for agents (no browser)

Base URL: https://ncpa-sound.pages.dev

## Reading (no key needed, unchanged)
- `GET /api/events/range?start=2026-12-01&end=2026-12-31` – shows in a date range
- `GET /api/events` – everything
- `GET /api/crew-availability?dates=2026-12-05` – who is free/assigned/unavailable
- `GET /api/crew-roster` – crew names

## Writing crew (needs an agent key)
Ash creates a key in the site: Settings > Agent links > name it > copy the URL (shown once).
The key is the long string at the end of that URL. Revoke it any time in the same place.

Send it as a header: `Authorization: Bearer <key>`

- `GET /api/agent/shows?start=2026-12-01&end=2026-12-07` – shows with ids and crew
- `POST /api/agent/crew` body `{"event_id":123,"event_date":"2026-12-05","foh":["Name"],"stage":["A","B"]}`
- `POST /api/agent/maintenance-day` body `{"event_date":"2026-12-06","foh":[],"stage":["A"]}`

Names must match the crew roster. Every change is logged and shown in Settings.

Claude (MCP) agents can instead use the connector URL `/api/agent/mcp/<key>` with the same key.

## Editing anything else (title, venue, delete…)
`PUT/POST/DELETE /api/events…` need a logged-in website session (cookie/token from login), not an agent key.
