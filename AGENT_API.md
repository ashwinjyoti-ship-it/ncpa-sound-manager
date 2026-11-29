# Calendar API for agents (no browser, no keys)

Base URL: https://ncpa-sound.pages.dev  — just call these, nothing to set up.

## Read
- `GET /api/events` – all shows
- `GET /api/events/range?start=2026-12-01&end=2026-12-31` – shows in a date range
- `GET /api/events/:id` – one show
- `GET /api/crew-availability?dates=2026-12-05` – who is free / assigned / unavailable
- `GET /api/crew-roster` – crew names

## Write (JSON body; send only the fields you want to change)
- `PUT /api/events/:id` – update anything on a show, e.g. `{"call_time":"18:30"}`, `{"foh_crew":"Naren","stage_crew":"NS, Viraj"}`, `{"rider":"..."}`
- `POST /api/events` – add a show: `{"event_date":"2026-12-05","program":"Recital","venue":"Tata Theatre"}`
- `PUT /api/events/bulk-crew` – `{"ids":[1,2],"foh_crew":"Naren","stage_crew":["NS"]}`
- `POST /api/events/bulk-assign`, `POST /api/events/update-status`, `POST /api/events/bulk` (import)
- `DELETE /api/events/:id`, `POST /api/events/bulk-delete` – deletes, use carefully

Example:
`curl -X PUT https://ncpa-sound.pages.dev/api/events/123 -H 'content-type: application/json' -d '{"call_time":"18:30"}'`

## Not covered
Crew roster, venue list and settings (`/api/admin/...`) still need an admin login.
The older agent-key links still work, but a key is no longer required anywhere.

## Agents that only have the MCP connector ("NCPA SOUND CALENDAR")
No key needed. Tools mirror the API above:
`list_shows`, `add_show`, `update_show`, `delete_show`, `set_crew`, `set_crew_bulk`, `assign_crew_bulk`, `set_status`, `import_shows`, `delete_month`, `add_maintenance_day`.
`update_show` takes `event_id` plus only the fields to change.
