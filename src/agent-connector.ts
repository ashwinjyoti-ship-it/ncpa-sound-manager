// A narrow MCP endpoint for agents: read shows, set their crew, add a
// maintenance day. It cannot touch anything else. Access is by a revocable key
// that an admin creates in Settings, carried in the connector URL or as a
// Bearer token.
import type { Context, Hono } from 'hono'
import { requireAdminUser } from './auth-utils'
import { getActiveCrewNames } from './crew-endpoints'
import { broadcastUpsertByIds } from './event-sync'

type Bindings = {
  DB: D1Database
  EVENT_SYNC: DurableObjectNamespace
}
type Ctx = Context<{ Bindings: Bindings }>
type Args = Record<string, unknown>
type Crew = { foh_crew: string | null; stage_crew: string | null; crew: string | null }

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const MAINTENANCE_PROGRAM = 'Maintenance and Cleaning'
const DATE = /^\d{4}-\d{2}-\d{2}$/

class ToolError extends Error {}

const nameList = { type: 'array', items: { type: 'string' } }

const TOOLS = [
  {
    name: 'list_shows',
    description: 'Shows between two dates (inclusive) with their current crew, plus the crew roster. For searching by venue, crew or team use find_shows.',
    inputSchema: {
      type: 'object',
      properties: { start: { type: 'string', description: 'YYYY-MM-DD' }, end: { type: 'string', description: 'YYYY-MM-DD' } },
      required: ['start', 'end']
    }
  },
  {
    name: 'set_crew',
    description: 'Replace the crew on one show. event_date must match the show, as a guard against a wrong id. Pass empty lists to leave the show open. foh normally holds one name.',
    inputSchema: {
      type: 'object',
      properties: { event_id: { type: 'integer' }, event_date: { type: 'string' }, foh: nameList, stage: nameList },
      required: ['event_id', 'event_date', 'foh', 'stage']
    }
  },
  {
    name: 'update_show',
    description: 'Change any fields on one show. Send event_id plus only the fields to change: event_date, program, venue, team, sound_requirements, call_time, rider, notes, foh_crew, stage_crew, crew (text; crew names are comma separated). Other fields stay as they are.',
    inputSchema: {
      type: 'object',
      properties: {
        event_id: { type: 'integer' }, event_date: { type: 'string' }, program: { type: 'string' }, venue: { type: 'string' },
        team: { type: 'string' }, sound_requirements: { type: 'string' }, call_time: { type: 'string' },
        rider: { type: 'string' }, notes: { type: 'string' }, foh_crew: { type: 'string' }, stage_crew: { type: 'string' }, crew: { type: 'string' }
      },
      required: ['event_id']
    }
  },
  {
    name: 'add_show',
    description: 'Add a new show. event_date (YYYY-MM-DD), program and venue are required. Optional: team, sound_requirements, call_time, rider, notes, foh_crew, stage_crew (crew names comma separated).',
    inputSchema: {
      type: 'object',
      properties: {
        event_date: { type: 'string' }, program: { type: 'string' }, venue: { type: 'string' }, team: { type: 'string' },
        sound_requirements: { type: 'string' }, call_time: { type: 'string' }, rider: { type: 'string' }, notes: { type: 'string' },
        foh_crew: { type: 'string' }, stage_crew: { type: 'string' }
      },
      required: ['event_date', 'program', 'venue']
    }
  },
  { name: 'delete_show', description: 'Delete one show (and its conflict/sync rows).', inputSchema: { type: 'object', properties: { event_id: { type: 'integer' } }, required: ['event_id'] } },
  {
    name: 'set_crew_bulk',
    description: 'Set FOH and stage crew on several shows at once (replaces their crew). foh_crew and stage_crew are comma separated text.',
    inputSchema: { type: 'object', properties: { event_ids: { type: 'array', items: { type: 'integer' } }, foh_crew: { type: 'string' }, stage_crew: { type: 'string' } }, required: ['event_ids'] }
  },
  {
    name: 'assign_crew_bulk',
    description: 'Set the combined crew text on several shows at once.',
    inputSchema: { type: 'object', properties: { event_ids: { type: 'array', items: { type: 'integer' } }, crew: { type: 'string' } }, required: ['event_ids', 'crew'] }
  },
  {
    name: 'set_status',
    description: 'Set status (draft, confirmed, in_progress, completed, cancelled) on several shows.',
    inputSchema: { type: 'object', properties: { event_ids: { type: 'array', items: { type: 'integer' } }, status: { type: 'string' } }, required: ['event_ids', 'status'] }
  },
  {
    name: 'import_shows',
    description: 'Add many shows at once. events is a list of objects with event_date, program, venue and optional team, sound_requirements, call_time, crew, foh_crew, stage_crew, rider, notes.',
    inputSchema: { type: 'object', properties: { events: { type: 'array', items: { type: 'object' } } }, required: ['events'] }
  },
  { name: 'delete_month', description: 'Delete every show in a month. Use carefully.', inputSchema: { type: 'object', properties: { month: { type: 'integer' }, year: { type: 'integer' } }, required: ['month', 'year'] } },
  {
    name: 'find_shows',
    description: 'Search shows. All filters optional and combinable: venues (names or codes, e.g. "JBT"), crews (names), teams, dateFrom/dateTo (YYYY-MM-DD), hasRequirements (true/false), limit (default 500).',
    inputSchema: { type: 'object', properties: { venues: { type: 'array', items: { type: 'string' } }, crews: { type: 'array', items: { type: 'string' } }, teams: { type: 'array', items: { type: 'string' } }, dateFrom: { type: 'string' }, dateTo: { type: 'string' }, hasRequirements: { type: 'boolean' }, limit: { type: 'integer' } } }
  },
  { name: 'get_show', description: 'One show by id, with all fields and any other dates of the same multi-date show.', inputSchema: { type: 'object', properties: { event_id: { type: 'integer' } }, required: ['event_id'] } },
  {
    name: 'check_availability',
    description: 'Who is available, assigned or unavailable on one or more dates, plus the shows that day.',
    inputSchema: { type: 'object', properties: { dates: { type: 'array', items: { type: 'string' }, description: 'YYYY-MM-DD dates' } }, required: ['dates'] }
  },
  { name: 'get_stats', description: 'Dashboard totals for a date range (defaults to the next 90 days).', inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } } },
  { name: 'list_crew', description: 'Full crew roster including inactive members, with ids.', inputSchema: { type: 'object', properties: {} } },
  { name: 'add_crew_member', description: 'Add a person to the crew roster. name is required; they can then be assigned to shows.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sort_order: { type: 'integer' }, active: { type: 'boolean' }, include_in_ai: { type: 'boolean' } }, required: ['name'] } },
  { name: 'update_crew_member', description: 'Change a crew member. Send id plus only the fields to change.', inputSchema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, sort_order: { type: 'integer' }, active: { type: 'boolean' }, include_in_ai: { type: 'boolean' } }, required: ['id'] } },
  { name: 'remove_crew_member', description: 'Make a crew member inactive (past shows keep their name). Set permanent true to delete the row.', inputSchema: { type: 'object', properties: { id: { type: 'integer' }, permanent: { type: 'boolean' } }, required: ['id'] } },
  { name: 'list_venues', description: 'All venues including inactive, with ids and codes.', inputSchema: { type: 'object', properties: {} } },
  { name: 'add_venue', description: 'Add a venue. code is required (short name such as JBT); display_name is the full name.', inputSchema: { type: 'object', properties: { code: { type: 'string' }, display_name: { type: 'string' }, sort_order: { type: 'integer' }, active: { type: 'boolean' } }, required: ['code'] } },
  { name: 'update_venue', description: 'Change a venue. Send id plus only the fields to change.', inputSchema: { type: 'object', properties: { id: { type: 'integer' }, code: { type: 'string' }, display_name: { type: 'string' }, sort_order: { type: 'integer' }, active: { type: 'boolean' } }, required: ['id'] } },
  { name: 'remove_venue', description: 'Make a venue inactive. Set permanent true to delete it.', inputSchema: { type: 'object', properties: { id: { type: 'integer' }, permanent: { type: 'boolean' } }, required: ['id'] } },
  {
    name: 'add_show_multi_date',
    description: 'Add one show that runs on several dates (one row per date, linked). dates is a list of YYYY-MM-DD; program and venue required; optional team, sound_requirements, call_time, foh_crew, stage_crew, rider, notes.',
    inputSchema: { type: 'object', properties: { dates: { type: 'array', items: { type: 'string' } }, program: { type: 'string' }, venue: { type: 'string' }, team: { type: 'string' }, sound_requirements: { type: 'string' }, call_time: { type: 'string' }, foh_crew: { type: 'string' }, stage_crew: { type: 'string' }, rider: { type: 'string' }, notes: { type: 'string' } }, required: ['dates', 'program', 'venue'] }
  },
  {
    name: 'add_maintenance_day',
    description: 'Add a Maintenance and Cleaning record for a date. Does nothing if that date already has one.',
    inputSchema: {
      type: 'object',
      properties: { event_date: { type: 'string' }, foh: nameList, stage: nameList },
      required: ['event_date', 'foh', 'stage']
    }
  }
]

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

function newKey(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('')
}

function requireDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE.test(value)) throw new ToolError(`${field} must be YYYY-MM-DD`)
  return value
}

async function buildCrew(db: D1Database, args: Args): Promise<Crew> {
  const roster = await getActiveCrewNames(db)
  const known = new Map(roster.map(name => [name.toLowerCase(), name]))
  const parse = (field: 'foh' | 'stage') => {
    const value = args[field]
    if (!Array.isArray(value)) throw new ToolError(`${field} must be a list of names`)
    return value.map(entry => {
      const name = known.get(String(entry).trim().toLowerCase())
      if (!name) throw new ToolError(`"${entry}" is not on the crew roster (${roster.join(', ')})`)
      return name
    })
  }
  const foh = parse('foh')
  const stage = parse('stage')
  const all = [...foh, ...stage]
  if (new Set(all).size !== all.length) throw new ToolError('A name appears more than once')
  const join = (names: string[]) => names.join(', ') || null
  return { foh_crew: join(foh), stage_crew: join(stage), crew: join(all) }
}

function logChange(db: D1Database, linkId: number, event: { id: number; event_date: string; program: string }, before: Crew | null, after: Crew) {
  return db.prepare(`
    INSERT INTO agent_crew_changes (link_id, event_id, event_date, program, before_json, after_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(linkId, event.id, event.event_date, event.program, before && JSON.stringify(before), JSON.stringify(after))
}

async function listShows(c: Ctx, args: Args) {
  const start = requireDate(args.start, 'start')
  const end = requireDate(args.end, 'end')
  const { results } = await c.env.DB.prepare(`
    SELECT id, event_date, program, venue, team, sound_requirements, call_time, foh_crew, stage_crew, crew
    FROM events WHERE event_date BETWEEN ? AND ? ORDER BY event_date, venue, id
  `).bind(start, end).all()
  return { shows: results, roster: await getActiveCrewNames(c.env.DB) }
}

async function setCrew(c: Ctx, args: Args, linkId: number) {
  if (!Number.isInteger(args.event_id)) throw new ToolError('event_id must be a whole number')
  const date = requireDate(args.event_date, 'event_date')
  const show = await c.env.DB.prepare(
    'SELECT id, event_date, program, foh_crew, stage_crew, crew FROM events WHERE id = ?'
  ).bind(args.event_id).first<{ id: number; event_date: string; program: string } & Crew>()
  if (!show) throw new ToolError('No show with that id')
  if (show.event_date !== date) throw new ToolError(`Show ${show.id} is on ${show.event_date}, not ${date}. Nothing changed.`)

  const after = await buildCrew(c.env.DB, args)
  const before: Crew = { foh_crew: show.foh_crew, stage_crew: show.stage_crew, crew: show.crew }
  const changed = (Object.keys(after) as (keyof Crew)[]).some(key => (before[key] || null) !== after[key])
  if (changed) {
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE events SET foh_crew = ?, stage_crew = ?, crew = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .bind(after.foh_crew, after.stage_crew, after.crew, show.id),
      logChange(c.env.DB, linkId, show, before, after)
    ])
    await broadcastUpsertByIds(c.env, c.env.DB, [show.id])
  }
  return { event_id: show.id, event_date: date, program: show.program, changed, before, after }
}

const SHOW_FIELDS = ['event_date', 'program', 'venue', 'team', 'sound_requirements', 'call_time', 'rider', 'notes', 'foh_crew', 'stage_crew', 'crew']

async function updateShow(c: Ctx, args: Args, linkId: number) {
  if (!Number.isInteger(args.event_id)) throw new ToolError('event_id must be a whole number')
  const fields = SHOW_FIELDS.filter(key => Object.prototype.hasOwnProperty.call(args, key))
  if (!fields.length) throw new ToolError('Send at least one field to change')
  for (const key of fields) {
    const value = args[key]
    if (value !== null && typeof value !== 'string') throw new ToolError(`${key} must be text`)
  }
  if (fields.includes('event_date')) requireDate(args.event_date, 'event_date')
  const show = await c.env.DB.prepare('SELECT id, event_date, program FROM events WHERE id = ?')
    .bind(args.event_id).first<{ id: number; event_date: string; program: string }>()
  if (!show) throw new ToolError('No show with that id')

  const sets = fields.map(key => `${key} = ?`)
  const values = fields.map(key => (args[key] as string | null) || null)
  if (fields.includes('sound_requirements')) sets.push('requirements_updated = ' + (values[fields.indexOf('sound_requirements')] ? 1 : 0))
  await c.env.DB.prepare(`UPDATE events SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .bind(...values, show.id).run()
  await broadcastUpsertByIds(c.env, c.env.DB, [show.id])
  return { event_id: show.id, updated: fields }
}

const NEW_SHOW_FIELDS = ['team', 'sound_requirements', 'call_time', 'rider', 'notes', 'foh_crew', 'stage_crew']

async function addShow(c: Ctx, args: Args, linkId: number) {
  const date = requireDate(args.event_date, 'event_date')
  for (const key of ['program', 'venue']) {
    if (typeof args[key] !== 'string' || !(args[key] as string).trim()) throw new ToolError(`${key} is required`)
  }
  const extra = NEW_SHOW_FIELDS.filter(key => typeof args[key] === 'string' && (args[key] as string).trim() !== '')
  const columns = ['event_date', 'program', 'venue', ...extra]
  const values: unknown[] = [date, (args.program as string).trim(), (args.venue as string).trim(), ...extra.map(key => (args[key] as string).trim())]
  const crew = [args.foh_crew, args.stage_crew].filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(v => v.trim()).join(', ')
  if (crew) { columns.push('crew'); values.push(crew) }
  columns.push('requirements_updated', 'source')
  values.push(extra.includes('sound_requirements') ? 1 : 0, 'manual')
  const marks = columns.map(() => '?').join(', ')
  const inserted = await c.env.DB.prepare(`INSERT INTO events (${columns.join(', ')}) VALUES (${marks})`).bind(...values).run()
  const id = Number(inserted.meta.last_row_id)
  await broadcastUpsertByIds(c.env, c.env.DB, [id])
  return { event_id: id, added: true }
}

async function addMaintenanceDay(c: Ctx, args: Args, linkId: number) {
  const date = requireDate(args.event_date, 'event_date')
  const crew = await buildCrew(c.env.DB, args)
  const existing = await c.env.DB.prepare(
    "SELECT id FROM events WHERE event_date = ? AND lower(program) LIKE 'maintenance%'"
  ).bind(date).first<{ id: number }>()
  if (existing) return { event_id: existing.id, added: false }

  const inserted = await c.env.DB.prepare(`
    INSERT INTO events (event_date, program, venue, team, foh_crew, stage_crew, crew, requirements_updated, source)
    VALUES (?, ?, 'Other', 'Others', ?, ?, ?, 0, 'manual')
  `).bind(date, MAINTENANCE_PROGRAM, crew.foh_crew, crew.stage_crew, crew.crew).run()
  const id = Number(inserted.meta.last_row_id)
  await logChange(c.env.DB, linkId, { id, event_date: date, program: MAINTENANCE_PROGRAM }, null, crew).run()
  await broadcastUpsertByIds(c.env, c.env.DB, [id])
  return { event_id: id, added: true }
}

// Tools that call the site's own routes, so the connector always does exactly
// what the website API does (and cannot drift from it).
let siteApp: Hono<any> | null = null
function forward(method: string, path: (a: Args) => string, body: (a: Args) => unknown = () => undefined) {
  return async (c: Ctx, args: Args) => {
    const payload = body(args)
    const response = await siteApp!.fetch(new Request(new URL(path(args), c.req.url), {
      method, headers: { 'content-type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload)
    }), c.env, (() => { try { return c.executionCtx } catch { return undefined } })())
    const result: any = await response.json().catch(() => ({}))
    if (!response.ok || result.success === false) throw new ToolError(result.error || `Request failed (${response.status})`)
    return result
  }
}
const needIds = (args: Args) => {
  if (!Array.isArray(args.event_ids) || !args.event_ids.length || !args.event_ids.every(Number.isInteger)) throw new ToolError('event_ids must be a list of whole numbers')
  return args.event_ids
}

const only = (args: Args, keys: string[]) =>
  Object.fromEntries(keys.filter(key => args[key] !== undefined).map(key => [key, args[key]]))
const wholeNumber = (args: Args, field: string) => {
  if (!Number.isInteger(args[field])) throw new ToolError(`${field} must be a whole number`)
  return args[field]
}
const asList = (value: unknown) => (typeof value === 'string' ? [value] : value)
const query = (params: Record<string, unknown>) => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') search.set(key, String(value))
  const text = search.toString()
  return text ? `?${text}` : ''
}

const HANDLERS: Record<string, (c: Ctx, args: Args, linkId: number) => Promise<unknown>> = {
  list_shows: listShows,
  set_crew: setCrew,
  update_show: updateShow,
  add_show: addShow,
  find_shows: forward('POST', () => '/api/events/filter', a => ({ ...only(a, ['dateFrom', 'dateTo', 'hasRequirements', 'sortBy', 'sortOrder', 'limit']), venues: asList(a.venues), crews: asList(a.crews), teams: asList(a.teams) })),
  get_show: forward('GET', a => `/api/events/${wholeNumber(a, 'event_id')}`),
  check_availability: forward('GET', a => {
    const dates = asList(a.dates)
    if (!Array.isArray(dates) || !dates.length) throw new ToolError('dates must be one or more YYYY-MM-DD dates')
    dates.forEach(date => requireDate(date, 'dates'))
    return `/api/crew-availability${query({ dates: dates.join(',') })}`
  }),
  get_stats: forward('GET', a => `/api/dashboard/stats${query({ from: a.from, to: a.to })}`),
  list_crew: forward('GET', () => '/api/admin/crew'),
  add_crew_member: forward('POST', () => '/api/admin/crew', a => only(a, ['name', 'sort_order', 'active', 'include_in_ai'])),
  update_crew_member: forward('PUT', a => `/api/admin/crew/${wholeNumber(a, 'id')}`, a => only(a, ['name', 'sort_order', 'active', 'include_in_ai'])),
  remove_crew_member: forward('DELETE', a => `/api/admin/crew/${wholeNumber(a, 'id')}${a.permanent === true ? '?hard=1' : ''}`),
  list_venues: forward('GET', () => '/api/admin/venues'),
  add_venue: forward('POST', () => '/api/admin/venues', a => only(a, ['code', 'display_name', 'sort_order', 'active'])),
  update_venue: forward('PUT', a => `/api/admin/venues/${wholeNumber(a, 'id')}`, a => only(a, ['code', 'display_name', 'sort_order', 'active'])),
  remove_venue: forward('DELETE', a => `/api/admin/venues/${wholeNumber(a, 'id')}${a.permanent === true ? '?hard=1' : ''}`),
  add_show_multi_date: forward('POST', () => '/api/events/multi-date', a => only(a, ['dates', 'program', 'venue', 'team', 'sound_requirements', 'call_time', 'crew', 'foh_crew', 'stage_crew', 'rider', 'notes'])),
  delete_show: forward('DELETE', a => {
    if (!Number.isInteger(a.event_id)) throw new ToolError('event_id must be a whole number')
    return `/api/events/${a.event_id}`
  }),
  set_crew_bulk: forward('PUT', () => '/api/events/bulk-crew', a => ({ ids: needIds({ event_ids: a.event_ids }), foh_crew: a.foh_crew ?? '', stage_crew: a.stage_crew ?? '' })),
  assign_crew_bulk: forward('POST', () => '/api/events/bulk-assign', a => ({ eventIds: needIds(a), crew: a.crew })),
  set_status: forward('POST', () => '/api/events/update-status', a => ({ eventIds: needIds(a), status: a.status })),
  import_shows: forward('POST', () => '/api/events/bulk', a => ({ events: a.events, source: 'manual' })),
  delete_month: forward('POST', () => '/api/events/bulk-delete', a => ({ month: a.month, year: a.year })),
  add_maintenance_day: addMaintenanceDay
}

async function findLink(c: Ctx): Promise<number | null> {
  const key = c.req.param('key') || c.req.header('Authorization')?.match(/^Bearer (.+)$/)?.[1]
  if (!key) return 0 // no key given: open access (single-user app); changes are logged as link 0
  const link = await c.env.DB.prepare(
    'SELECT id FROM agent_links WHERE key_hash = ? AND revoked_at IS NULL'
  ).bind(await sha256(key)).first<{ id: number }>()
  if (!link) return null
  await c.env.DB.prepare('UPDATE agent_links SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?').bind(link.id).run()
  return link.id
}

async function handleMcp(c: Ctx) {
  const linkId = await findLink(c)
  if (linkId === null) return c.json({ error: 'Unknown or revoked agent link' }, 401)

  const message = await c.req.json().catch(() => null)
  if (!message || typeof message.method !== 'string') {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }, 400)
  }
  const { id, method, params } = message
  if (id === undefined) return c.body(null, 202)

  const reply = (result: unknown) => c.json({ jsonrpc: '2.0', id, result })
  const fail = (code: number, text: string) => c.json({ jsonrpc: '2.0', id, error: { code, message: text } })

  if (method === 'initialize') {
    const asked = params?.protocolVersion
    return reply({
      protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'ncpa-sound-crew', version: '1.0.0' }
    })
  }
  if (method === 'ping') return reply({})
  if (method === 'tools/list') return reply({ tools: TOOLS })
  if (method === 'tools/call') {
    const handler = Object.hasOwn(HANDLERS, params?.name) ? HANDLERS[params.name] : undefined
    if (!handler) return fail(-32602, `Unknown tool "${params?.name}". Available: ${Object.keys(HANDLERS).join(', ')}`)
    const respond = (text: string, isError: boolean) => reply({ content: [{ type: 'text', text }], isError })
    try {
      return respond(JSON.stringify(await handler(c, params.arguments || {}, linkId)), false)
    } catch (error) {
      if (error instanceof ToolError) return respond(error.message, true)
      console.error('agent connector tool failed:', error)
      return respond('The calendar could not complete that request', true)
    }
  }
  return fail(-32601, 'Method not found')
}

// Plain-HTTP twins of the MCP tools, for agents that just call URLs.
// Same key (Bearer header or /:key in the path), same narrow powers.
async function handleRest(c: Ctx, tool: string, args: Args) {
  const linkId = await findLink(c)
  if (linkId === null) return c.json({ success: false, error: 'Unknown or revoked agent link' }, 401)
  try {
    return c.json({ success: true, ...(await HANDLERS[tool](c, args, linkId) as object) })
  } catch (error) {
    if (error instanceof ToolError) return c.json({ success: false, error: error.message }, 400)
    console.error('agent REST tool failed:', error)
    return c.json({ success: false, error: 'The calendar could not complete that request' }, 500)
  }
}

export function setupAgentConnector(app: Hono<any>) {
  siteApp = app
  app.get('/api/agent', c => c.json({
    name: 'NCPA Sound Calendar',
    guide: `${new URL(c.req.url).origin}/static/AGENT_API.md`,
    connector: `${new URL(c.req.url).origin}/api/agent/mcp`,
    auth: 'none',
    tools: TOOLS.map(tool => ({ name: tool.name, description: tool.description }))
  }))
  for (const prefix of ['/api/agent', '/api/agent/:key']) {
    app.get(`${prefix}/shows`, c => handleRest(c, 'list_shows', { start: c.req.query('start'), end: c.req.query('end') }))
    app.post(`${prefix}/add-show`, async c => handleRest(c, 'add_show', await c.req.json().catch(() => ({}))))
    app.post(`${prefix}/update-show`, async c => handleRest(c, 'update_show', await c.req.json().catch(() => ({}))))
    app.post(`${prefix}/crew`, async c => handleRest(c, 'set_crew', await c.req.json().catch(() => ({}))))
    app.post(`${prefix}/maintenance-day`, async c => handleRest(c, 'add_maintenance_day', await c.req.json().catch(() => ({}))))
  }
  app.post('/api/agent/mcp', handleMcp)
  app.post('/api/agent/mcp/:key', handleMcp)
  app.get('/api/agent/mcp', c => c.body(null, 405))
  app.get('/api/agent/mcp/:key', c => c.body(null, 405))

  app.get('/api/admin/agent-links', async (c: Ctx) => {
    const authError = await requireAdminUser(c)
    if (authError) return authError
    const links = await c.env.DB.prepare(
      'SELECT id, label, created_at, last_used_at FROM agent_links WHERE revoked_at IS NULL ORDER BY id'
    ).all()
    const changes = await c.env.DB.prepare(
      'SELECT event_date, program, before_json, after_json, created_at FROM agent_crew_changes ORDER BY id DESC LIMIT 20'
    ).all()
    return c.json({ success: true, links: links.results, changes: changes.results })
  })

  app.post('/api/admin/agent-links', async (c: Ctx) => {
    const authError = await requireAdminUser(c)
    if (authError) return authError
    const body = await c.req.json().catch(() => ({}))
    const label = String(body.label || '').trim().slice(0, 60)
    if (!label) return c.json({ success: false, error: 'Give the link a name' }, 400)
    const key = newKey()
    await c.env.DB.prepare('INSERT INTO agent_links (label, key_hash) VALUES (?, ?)').bind(label, await sha256(key)).run()
    return c.json({ success: true, url: `${new URL(c.req.url).origin}/api/agent/mcp/${key}` }, 201)
  })

  app.delete('/api/admin/agent-links/:id', async (c: Ctx) => {
    const authError = await requireAdminUser(c)
    if (authError) return authError
    await c.env.DB.prepare('UPDATE agent_links SET revoked_at = CURRENT_TIMESTAMP WHERE id = ?').bind(c.req.param('id')).run()
    return c.json({ success: true })
  })
}
