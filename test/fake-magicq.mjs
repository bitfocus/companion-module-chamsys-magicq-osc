// A stand-in for a MagicQ console: OSC over UDP, received on one port and sent from another
import dgram from 'node:dgram'
import { once } from 'node:events'
import osc from 'osc'

/** A UDP port nothing is using */
export async function freePort() {
	const socket = dgram.createSocket('udp4').bind(0, '127.0.0.1')
	await once(socket, 'listening')
	const { port } = socket.address()
	socket.close()
	await once(socket, 'close')
	return port
}

export async function fakeMagicQ() {
	const socket = dgram.createSocket('udp4').bind(0, '127.0.0.1')
	await once(socket, 'listening')
	const desk = {
		port: socket.address().port,
		/** The OSC TX port set on the console, where feedback goes */
		txPort: await freePort(),
		/** Every message received, as [address, type, value] */
		received: [],
		playbacks: Array(11).fill(0),
		executes: {},
		subscribed: false,
		online: true,
	}
	const send = (address, type, value) => {
		const packet = osc.writePacket({ address, args: [{ type, value }] }, { metadata: true })
		socket.send(packet, desk.txPort, '127.0.0.1')
	}
	// Levels come back in 255ths, and a playback at full arrives as 256/255
	const report = (percent) => Math.round((percent / 100) * 256) / 255

	socket.on('message', (data) => {
		if (!desk.online) return
		const { address, args } = osc.readPacket(data, { metadata: true })
		desk.received.push([address, args[0]?.type, args[0]?.value])
		if (address === '/feedback/pb+exec') {
			desk.subscribed = true
			for (let i = 1; i <= 10; i++) send(`/pb/${i}`, 'f', report(desk.playbacks[i]))
			for (const [id, level] of Object.entries(desk.executes)) send(`/exec/${id}`, 'f', level)
		}
		// Changes made over OSC are stored, but only reported in the next full dump
		const playback = address.match(/^\/pb\/(\d+)$/)
		if (playback) desk.playbacks[playback[1]] = args[0].value
		const execute = address.match(/^\/exec\/(\d+\/\d+)$/)
		if (execute) desk.executes[execute[1]] = args[0].value
	})

	/** Move a fader on the desk, which is reported straight away */
	desk.moveFader = (playback, percent) => {
		desk.playbacks[playback] = percent
		if (desk.subscribed) send(`/pb/${playback}`, 'f', report(percent))
	}
	desk.send = send
	desk.sendRaw = (data) => socket.send(data, desk.txPort, '127.0.0.1')
	/** Restarting forgets who asked for feedback */
	desk.restart = () => (desk.subscribed = false)
	desk.commands = () => desk.received.filter(([address]) => address !== '/feedback/pb+exec')
	desk.close = () => socket.close()
	return desk
}
