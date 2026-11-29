# NCPA Sound Calendar: guide for agents

Site: https://ncpa-sound.pages.dev
No key, no login, no browser. Just call the URLs, or use the connector tools.

## Two ways in (same powers)

**1. Connector (MCP)** `https://ncpa-sound.pages.dev/api/agent/mcp`
Tools: `list_shows`, `find_shows`, `get_show`, `check_availability`, `get_stats`,
`add_show`, `add_show_multi_date`, `update_show`, `delete_show`, `delete_month`,
`set_crew`, `set_crew_bulk`, `assign_crew_bulk`, `set_status`, `import_shows`,
`add_maintenance_day`, `list_crew`, `add_crew_member`, `update_crew_member`, `remove_crew_member`,
`list_venues`, `add_venue`, `update_venue`, `remove_venue`.
`GET https://ncpa-sound.pages.dev/api/agent` lists them too.

**2. Plain URLs** (JSON in, JSON out). Examples use curl.

## Read
| What | Call |
|---|---|
| Shows in a date range | `GET /api/events/range?start=2026-12-01&end=2026-12-31` |
| Search by venue / crew / team / dates | `POST /api/events/filter` `{"venues":["JBT"],"crews":["Naren"],"dateFrom":"2026-12-01","dateTo":"2026-12-31"}` |
| One show | `GET /api/events/123` |
| Everything | `GET /api/events` |
| Who is free on a date | `GET /api/crew-availability?dates=2026-12-05` |
| Crew names / venues | `GET /api/crew-roster`, `GET /api/venues` |
| Full crew / venue lists with ids | `GET /api/admin/crew`, `GET /api/admin/venues` |
| Totals | `GET /api/dashboard/stats?from=2026-12-01&to=2026-12-31` |

## Write (send only the fields you want to change)
| What | Call |
|---|---|
| Change a show | `PUT /api/events/123` `{"call_time":"18:30"}` (also `foh_crew`, `stage_crew`, `rider`, `notes`, `venue`, `sound_requirements`…) |
| Add a show | `POST /api/events` `{"event_date":"2026-12-05","program":"Recital","venue":"Tata Theatre"}` |
| Show on several dates | `POST /api/events/multi-date` `{"dates":["2026-12-05","2026-12-06"],"program":"...","venue":"..."}` |
| Delete a show | `DELETE /api/events/123` |
| Crew on many shows | `PUT /api/events/bulk-crew` `{"ids":[1,2],"foh_crew":"Naren","stage_crew":"NS, Viraj"}` |
| Status on many shows | `POST /api/events/update-status` `{"eventIds":[1,2],"status":"confirmed"}` |
| Import many shows | `POST /api/events/bulk` `{"events":[{...}]}` |
| Crew roster | `POST /api/admin/crew` `{"name":"X"}`, `PUT /api/admin/crew/ID`, `DELETE /api/admin/crew/ID` (add `?hard=1` to remove for good) |
| Venues | `POST /api/admin/venues` `{"code":"JBT"}`, `PUT /api/admin/venues/ID`, `DELETE /api/admin/venues/ID` |

Example: `curl -X PUT https://ncpa-sound.pages.dev/api/events/123 -H 'content-type: application/json' -d '{"call_time":"18:30"}'`

## Rules worth knowing
- Dates are `YYYY-MM-DD`. Crew names should match the roster.
- Nazar can FOH International Music only at the Experimental Theatre. The site does not enforce this; check it before assigning.
- Errors come back as `{"success":false,"error":"what went wrong"}` (connector: `isError` with the same text).
- Not available to agents: the AI assistant, user accounts and the Anthropic API key setting.
