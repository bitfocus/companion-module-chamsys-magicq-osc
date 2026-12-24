import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import osc from 'osc'
import { assertDefinitionsAreValid, startModule, waitFor } from './companion-host.mjs'
import { fakeMagicQ, freePort } from './fake-magicq.mjs'

const cleanups = []
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()()
})

async function start(desk, config = {}) {
	const t = await startModule({
		config: {
			host: '127.0.0.1',
			port: String(desk.port),
			enableFeedback: true,
			rxPort: String(desk.txPort),
			forwardOSC: false,
			forwardPort: '12321',
			...config,
		},
	})
	cleanups.push(() => t.destroy())
	return t
}

async function connect(config, setup) {
	const desk = await fakeMagicQ()
	cleanups.push(() => desk.close())
	setup?.(desk)
	const t = await start(desk, config)
	await waitFor(() => t.status() === 'ok', 'the connection')
	/** Run an action, then return the one message the console received because of it */
	const sent = async (actionId, options) => {
		const before = desk.commands().length
		await t.run(actionId, options)
		await waitFor(() => desk.commands().length > before, `${actionId} to arrive`)
		assert.equal(desk.commands().length, before + 1)
		return desk.commands().at(-1)
	}
	return { desk, t, sent }
}

test('asks for feedback and loads the levels', async () => {
	const { t } = await connect({}, (desk) => {
		desk.playbacks[3] = 100
		desk.executes['2/7'] = 0.5
	})
	await waitFor(() => t.variables.exec2_7 === 50, 'the execute level')
	assert.equal(t.variables.pb3, 100)
	assert.equal(t.variables.pb1, 0)
})

test('Companion accepts every default and preset', async () => {
	const { t } = await connect()
	await assertDefinitionsAreValid(t)
})

test('sends the documented messages', async () => {
	const { sent } = await connect()
	assert.deepEqual(await sent('pb', { pbId: '2', pbVal: '75' }), ['/pb/2', 'i', 75])
	assert.deepEqual(await sent('pbAdjust', { pbId: '2', pbVal: '-15' }), ['/pb/2', 'i', 60])
	assert.deepEqual(await sent('pbGo', { pbId: '4' }), ['/pb/4/go', undefined, undefined])
	assert.deepEqual(await sent('pbFlash', { pbId: '5', pbFId: '2' }), ['/pb/5/flash', 'i', 1])
	assert.deepEqual(await sent('pbFlash', { pbId: '5', pbFId: '2' }), ['/pb/5/flash', 'i', 0])
	assert.deepEqual(await sent('pbPause', { pbId: '4' }), ['/pb/4/pause', undefined, undefined])
	assert.deepEqual(await sent('pbRelease', { pbId: '4' }), ['/pb/4/release', undefined, undefined])
	assert.deepEqual(await sent('pbJump', { pbId: '1', cue: '2.5' }), ['/pb/1/2.5', undefined, undefined])
	assert.deepEqual(await sent('dbo', { dboId: '2' }), ['/dbo', 'i', 1])
	assert.deepEqual(await sent('dbo', { dboId: '2' }), ['/dbo', 'i', 0])
	assert.deepEqual(await sent('swap', { swapId: '1' }), ['/swap', 'i', 1])
	assert.deepEqual(await sent('execute', { exeP: '1', exeNr: '9', exeVal: '50' }), ['/exec/1/9', 'f', 0.5])
	assert.deepEqual(await sent('execute', { exeP: '1', exeNr: '9', exeToggle: true }), ['/exec/1/9', 'f', 0])
	assert.deepEqual(await sent('executeAdjust', { exeP: '1', exeNr: '9', exeVal: '25' }), ['/exec/1/9', 'f', 0.25])
	assert.deepEqual(await sent('tenScene', { tenSceneItem: '3', tenSceneZone: '2', tenSceneVal: '1' }), [
		'/10scene/3/2',
		'f',
		1,
	])
	assert.deepEqual(await sent('rpc', { rpcCmd: '1,1H' }), ['/rpc', 's', '1,1H'])
})

test('nothing is sent for a playback or execute the console cannot address', async () => {
	const { desk, t } = await connect()
	await t.run('pb', { pbId: '11', pbVal: '100' })
	await t.run('execute', { exeP: '11', exeNr: '1', exeVal: '100' })
	await assert.rejects(t.run('pb', { pbId: 'x', pbVal: '100' }), /Companion refuses pb/)
	await sleep(100)
	assert.deepEqual(desk.commands(), [])
	assert.equal(t.logs.filter(({ level }) => level === 'warn').length, 2)
})

test('buttons follow faders moved on the desk', async () => {
	const { desk, t } = await connect()
	const active = await t.feedback('pb', { pbId: '6', pbComp: 'isActive' })
	assert.equal(active(), false)
	desk.moveFader(6, 100)
	await waitFor(() => active() === true, 'the feedback')
	assert.equal(t.variables.pb6, 100)
	desk.moveFader(6, 0)
	await waitFor(() => active() === false, 'the feedback to clear')
})

test('unusable messages are ignored', async () => {
	const { desk, t } = await connect()
	desk.sendRaw(Buffer.from('not osc'))
	desk.send('/pb/99', 'f', 1)
	desk.send('/pb/2', 's', 'loud')
	desk.send('/exec/50/1', 'f', 1)
	desk.moveFader(1, 40)
	await waitFor(() => t.variables.pb1 === 40, 'the next message')
	assert.equal(t.status(), 'ok')
	assert.equal(t.variables.pb2, 0)
	assert.equal(t.variables.exec50_1, undefined)
})

test('forwards the console to Companion', async () => {
	const companion = dgram.createSocket('udp4').bind(0, '127.0.0.1')
	await once(companion, 'listening')
	cleanups.push(() => companion.close())
	const forwarded = []
	companion.on('message', (data) => forwarded.push(osc.readPacket(data, {})))
	const desk = await fakeMagicQ()
	cleanups.push(() => desk.close())
	const t = await start(desk, {
		enableFeedback: false,
		forwardOSC: true,
		forwardPort: String(companion.address().port),
	})
	await waitFor(() => t.status() === 'ok', 'the connection')
	desk.send('/location/1/0/1/press', 'i', 1)
	await waitFor(() => forwarded.length === 1, 'the forwarded message')
	assert.equal(forwarded[0].address, '/location/1/0/1/press')
})

test('works without feedback, and shows what was sent', async () => {
	const { desk, t, sent } = await connect({ enableFeedback: false })
	await sent('pb', { pbId: '1', pbVal: '80' })
	assert.equal(t.variables.pb1, 80)
	assert.equal(desk.subscribed, false)
})

test('a config that cannot work is reported', async () => {
	const desk = await fakeMagicQ()
	cleanups.push(() => desk.close())
	const port = await freePort()
	for (const config of [
		{ host: '' },
		{ rxPort: '' },
		{ forwardOSC: true, rxPort: `${port}`, forwardPort: `${port}` },
	]) {
		assert.equal((await start(desk, config)).status(), 'bad_config', JSON.stringify(config))
	}
})

test('a feedback port in use is retried until it is free', async () => {
	const desk = await fakeMagicQ()
	cleanups.push(() => desk.close())
	const blocker = dgram.createSocket('udp4').bind(desk.txPort, '0.0.0.0')
	await once(blocker, 'listening')
	const t = await start(desk)
	await waitFor(() => t.status() === 'connection_failure', 'the failure')
	blocker.close()
	await waitFor(() => t.status() === 'ok', 'the retry', 8000)
})

// The module waits 10 seconds before it decides the console is quiet
test('warns while the console is silent, and recovers when it answers', async () => {
	const desk = await fakeMagicQ()
	cleanups.push(() => desk.close())
	desk.online = false
	const t = await start(desk)
	await waitFor(() => t.status() === 'unknown_warning', 'the warning', 12000)
	desk.online = true
	await waitFor(() => t.status() === 'ok', 'the next request', 12000)

	desk.restart()
	await waitFor(() => desk.subscribed, 'the module to subscribe again', 12000)
	assert.equal(t.status(), 'ok')
})
