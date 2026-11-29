import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

execFileSync('npm', ['run', 'build'], { cwd: process.cwd(), stdio: 'inherit' })
const worker = await import(`${pathToFileURL(`${process.cwd()}/dist/_worker.js`).href}?agent-test=${Date.now()}`)

function d1(sqlite) {
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => {
      const info = sqlite.prepare(sql).run(...args)
      return { success: true, meta: { last_row_id: Number(info.lastInsertRowid) } }
    }
  })
  return {
    prepare: (sql) => statement(sql),
    batch: async (statements) => Promise.all(statements.map(s => s.run()))
  }
}

function setup(role = 'admin') {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE events (id INTEGER PRIMARY KEY, event_date TEXT, program TEXT, venue TEXT, team TEXT,
      sound_requirements TEXT, call_time TEXT, crew TEXT, foh_crew TEXT, stage_crew TEXT,
      requirements_updated INTEGER, source TEXT, updated_at TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, status TEXT);
    CREATE TABLE sessions (token TEXT, user_id INTEGER, expires_at TEXT);
    CREATE TABLE sound_crew (id INTEGER PRIMARY KEY, name TEXT, active INTEGER, sort_order INTEGER, include_in_ai INTEGER, created_at TEXT, updated_at TEXT);
    INSERT INTO sound_crew (name, active, sort_order, include_in_ai) VALUES ('Naren',1,1,1), ('NS',1,2,1), ('Viraj',1,3,1);
    INSERT INTO events (id, event_date, program, venue, sound_requirements) VALUES (1, '2026-12-05', 'Recital', 'TT', '2 mics');
    INSERT INTO users VALUES (1, 'a@example.com', '${role}', 'approved');
    INSERT INTO sessions VALUES ('s', 1, '2099-01-01');
  `)
  sqlite.exec(readFileSync('migrations/0014_agent_connector.sql', 'utf8'))
  const env = { DB: d1(sqlite) }
  const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const response = await worker.default.fetch(new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body)
    }), env)
    return { status: response.status, body: await response.json().catch(() => null) }
  }
  const admin = { cookie: 'session_token=s' }
  const createLink = async () => {
    const { body } = await call('/api/admin/agent-links', { method: 'POST', headers: admin, body: { label: 'test' } })
    return new URL(body.url).pathname
  }
  const rpc = (path, method, params, headers) =>
    call(path, { method: 'POST', headers, body: { jsonrpc: '2.0', id: 1, method, params } })
  const tool = async (path, name, args) => {
    const { body } = await rpc(path, 'tools/call', { name, arguments: args })
    const text = body.result.content[0].text
    return { isError: body.result.isError, data: body.result.isError ? text : JSON.parse(text) }
  }
  const show = () => ({ ...sqlite.prepare('SELECT * FROM events WHERE id = 1').get() })
  return { sqlite, call, admin, createLink, rpc, tool, show }
}

const crewArgs = { event_id: 1, event_date: '2026-12-05', foh: ['naren'], stage: ['NS'] }

test('only an admin can create a link', async () => {
  const anonymous = setup()
  assert.equal((await anonymous.call('/api/admin/agent-links', { method: 'POST', body: { label: 'x' } })).status, 401)
  const user = setup('user')
  assert.equal((await user.call('/api/admin/agent-links', { method: 'POST', headers: user.admin, body: { label: 'x' } })).status, 403)
})

test('the stored value is not the key', async () => {
  const t = setup()
  const path = await t.createLink()
  const stored = t.sqlite.prepare('SELECT key_hash FROM agent_links').get().key_hash
  assert.equal(path.split('/').pop().length, 64)
  assert.notEqual(stored, path.split('/').pop())
})

test('a wrong key cannot read or write', async () => {
  const t = setup()
  await t.createLink()
  const { status } = await t.rpc(`/api/agent/mcp/${'0'.repeat(64)}`, 'tools/call', { name: 'set_crew', arguments: crewArgs })
  assert.equal(status, 401)
  assert.equal((await t.rpc('/api/agent/mcp', 'tools/list')).status, 200) // no key at all is open access
  assert.equal(t.show().crew, null)
})

test('the key works as a Bearer token and every listed tool has a handler', async () => {
  const t = setup()
  const key = (await t.createLink()).split('/').pop()
  const { body } = await t.rpc('/api/agent/mcp', 'tools/list', undefined, { authorization: `Bearer ${key}` })
  const names = body.result.tools.map(x => x.name)
  assert.equal(new Set(names).size, names.length)
  for (const name of ['list_shows', 'find_shows', 'get_show', 'add_show', 'update_show', 'delete_show', 'list_crew', 'add_venue']) assert.ok(names.includes(name), name)
  for (const tool of body.result.tools) {
    assert.ok(tool.description.length > 15, `${tool.name} needs a description`)
    const reply = await t.rpc('/api/agent/mcp', 'tools/call', { name: tool.name, arguments: {} })
    assert.doesNotMatch(JSON.stringify(reply.body), /Unknown tool/, `${tool.name} has no handler`)
  }
  const unknown = await t.rpc('/api/agent/mcp', 'tools/call', { name: 'nope', arguments: {} })
  assert.match(unknown.body.error.message, /Available: .*add_show/)
})

test('set_crew writes only crew, logs once, and repeats safely', async () => {
  const t = setup()
  const path = await t.createLink()
  assert.equal((await t.tool(path, 'set_crew', crewArgs)).data.changed, true)
  assert.equal((await t.tool(path, 'set_crew', crewArgs)).data.changed, false)
  const row = t.show()
  assert.deepEqual([row.foh_crew, row.stage_crew, row.crew], ['Naren', 'NS', 'Naren, NS'])
  assert.deepEqual([row.program, row.venue, row.sound_requirements], ['Recital', 'TT', '2 mics'])
  assert.equal(t.sqlite.prepare('SELECT COUNT(*) n FROM agent_crew_changes').get().n, 1)
})

test('bad input changes nothing', async () => {
  const t = setup()
  const path = await t.createLink()
  for (const bad of [
    { ...crewArgs, foh: ['Visit evil.example'] },
    { ...crewArgs, event_date: '2026-12-06' },
    { ...crewArgs, stage: ['Naren'] },
    { ...crewArgs, event_id: 99 }
  ]) {
    assert.equal((await t.tool(path, 'set_crew', bad)).isError, true)
  }
  assert.equal(t.show().crew, null)
})

test('a maintenance day is added once', async () => {
  const t = setup()
  const path = await t.createLink()
  const args = { event_date: '2026-12-07', foh: ['Viraj'], stage: [] }
  assert.equal((await t.tool(path, 'add_maintenance_day', args)).data.added, true)
  assert.equal((await t.tool(path, 'add_maintenance_day', args)).data.added, false)
  const { data } = await t.tool(path, 'list_shows', { start: '2026-12-07', end: '2026-12-07' })
  assert.deepEqual(data.shows.map(s => [s.program, s.venue, s.foh_crew]), [['Maintenance and Cleaning', 'Other', 'Viraj']])
})

test('a switched-off link stops working', async () => {
  const t = setup()
  const path = await t.createLink()
  await t.call('/api/admin/agent-links/1', { method: 'DELETE', headers: t.admin })
  assert.equal((await t.rpc(path, 'tools/list')).status, 401)
})

test('plain HTTP endpoints work with the same key and reject bad ones', async () => {
  const t = setup()
  const path = await t.createLink()
  const key = path.split('/').pop()
  const bearer = { authorization: `Bearer ${key}` }
  const shows = await t.call('/api/agent/shows?start=2026-12-01&end=2026-12-31', { headers: bearer })
  assert.equal(shows.body.shows.length, 1)
  const set = await t.call('/api/agent/crew', { method: 'POST', headers: bearer, body: crewArgs })
  assert.equal(set.body.changed, true)
  assert.equal(t.show().foh_crew, 'Naren')
  assert.equal((await t.call('/api/agent/shows?start=2026-12-01&end=2026-12-31')).status, 200) // keyless is open
  assert.equal((await t.call('/api/agent/crew', { method: 'POST', headers: { authorization: 'Bearer nope' }, body: crewArgs })).status, 401)
  assert.equal((await t.call('/api/agent/crew', { method: 'POST', headers: bearer, body: { ...crewArgs, foh: ['Ghost'] } })).status, 400)
})

test('update_show changes only the fields sent', async () => {
  const t = setup()
  const path = await t.createLink()
  const ok = await t.tool(path, 'update_show', { event_id: 1, call_time: '18:30' })
  assert.deepEqual(ok.data.updated, ['call_time'])
  const row = t.show()
  assert.deepEqual([row.call_time, row.program, row.sound_requirements], ['18:30', 'Recital', '2 mics'])
  assert.equal((await t.tool(path, 'update_show', { event_id: 99, call_time: '1' })).isError, true)
  assert.equal((await t.tool(path, 'update_show', { event_id: 1 })).isError, true)
  assert.equal((await t.tool(path, 'update_show', { event_id: 1, event_date: 'bad' })).isError, true)
})

test('add_show adds a show and checks required fields', async () => {
  const t = setup()
  const path = await t.createLink()
  const ok = await t.tool(path, 'add_show', { event_date: '2026-12-09', program: 'Jazz Night', venue: 'Experimental', call_time: '17:00', foh_crew: 'Naren' })
  assert.equal(ok.data.added, true)
  const row = t.sqlite.prepare('SELECT * FROM events WHERE id = ?').get(ok.data.event_id)
  assert.deepEqual([row.program, row.venue, row.call_time, row.foh_crew, row.crew], ['Jazz Night', 'Experimental', '17:00', 'Naren', 'Naren'])
  assert.equal((await t.tool(path, 'add_show', { event_date: '2026-12-09', program: 'x' })).isError, true)
  assert.equal((await t.tool(path, 'add_show', { event_date: 'bad', program: 'x', venue: 'y' })).isError, true)
})

test('no key needed, and bulk tools reuse the site routes', async () => {
  const t = setup()
  const { body } = await t.rpc('/api/agent/mcp', 'tools/call', { name: 'set_crew_bulk', arguments: { event_ids: [1], foh_crew: 'Naren', stage_crew: 'NS' } })
  assert.equal(body.result.isError, false, body.result.content[0].text)
  assert.equal(t.show().foh_crew, 'Naren')
  const bad = await t.rpc('/api/agent/mcp', 'tools/call', { name: 'set_crew_bulk', arguments: { event_ids: 'x' } })
  assert.equal(bad.body.result.isError, true)
})

test('read and roster tools work without a key', async () => {
  const t = setup()
  const call = async (name, args) => {
    const { body } = await t.rpc('/api/agent/mcp', 'tools/call', { name, arguments: args })
    return { isError: body.result.isError, text: body.result.content[0].text }
  }
  const one = await call('get_show', { event_id: 1 })
  assert.equal(one.isError, false, one.text)
  assert.equal(JSON.parse(one.text).data.program, 'Recital')
  assert.equal((await call('get_show', { event_id: 999 })).isError, true)
  const added = await call('add_crew_member', { name: 'Zed' })
  assert.equal(added.isError, false, added.text)
  assert.ok(JSON.parse((await call('list_crew', {})).text).crew.some(m => m.name === 'Zed'))
  const found = await call('find_shows', { dateFrom: '2026-12-01', dateTo: '2026-12-31' })
  assert.equal(found.isError, false, found.text)
  assert.equal((await call('check_availability', { dates: ['bad'] })).isError, true)
})

test('GET /api/agent lists the tools and the guide', async () => {
  const t = setup()
  const { status, body } = await t.call('/api/agent')
  assert.equal(status, 200)
  assert.ok(body.tools.length > 20)
  assert.match(body.guide, /AGENT_API\.md$/)
})
