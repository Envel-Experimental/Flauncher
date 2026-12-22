/**
 * @jest-environment node
 *
 * Regression suite for the P2P download race and request lifecycle fixes.
 * Every test drives the real P2PEngine implementation through its public
 * request API, using only fake sockets/peers and mocked Hyperswarm/DHT.
 */
const crypto = require('crypto')
const { EventEmitter } = require('events')

describe('P2PEngine - Race Streams & Request Lifecycle Regressions', () => {
    let p2pEngine
    let ConfigManager

    beforeEach(() => {
        jest.resetModules()
        const actualOs = jest.requireActual('os')
        jest.doMock('os', () => ({
            ...actualOs,
            loadavg: jest.fn().mockReturnValue([0, 0, 0]),
            cpus: jest.fn().mockReturnValue(new Array(4))
        }))

        jest.doMock('hyperswarm', () => jest.fn().mockImplementation(() => ({
            on: jest.fn(),
            join: jest.fn().mockReturnValue({ flushed: jest.fn().mockResolvedValue() }),
            destroy: jest.fn().mockResolvedValue(),
            peers: []
        })))
        jest.doMock('hyperdht', () => jest.fn().mockImplementation(() => ({
            on: jest.fn(),
            destroy: jest.fn().mockResolvedValue(),
            bootstrapped: false,
            nodes: new Map()
        })))

        jest.doMock('@core/configmanager', () => ({
            getSettings: jest.fn().mockReturnValue({
                deliveryOptimization: { globalOptimization: true }
            }),
            getP2PUploadLimit: jest.fn().mockReturnValue(15),
            isLoaded: jest.fn().mockReturnValue(true),
            getLauncherDirectorySync: jest.fn().mockReturnValue('/mock/launcher'),
            getP2PUploadEnabled: jest.fn().mockReturnValue(true),
            getLocalOptimization: jest.fn().mockReturnValue(true),
            getCommonDirectorySync: jest.fn().mockReturnValue('/mock/common'),
            getDataDirectory: jest.fn().mockReturnValue('/mock/data')
        }))

        jest.doMock('@network/PeerHandler', () => jest.fn())
        jest.doMock('@network/PeerPersistence', () => ({
            load: jest.fn().mockResolvedValue(),
            getPeers: jest.fn().mockReturnValue([]),
            updatePeer: jest.fn()
        }))
        jest.doMock('@network/StatsManager', () => ({
            init: jest.fn()
        }))
        jest.doMock('@core/util/RateLimiter', () => ({
            update: jest.fn(),
            throttle: jest.fn()
        }))

        p2pEngine = require('@network/P2PEngine')
        ConfigManager = require('@core/configmanager')

        // Keep tests deterministic and avoid touching real DHT/swarm state.
        p2pEngine.swarm = { destroyed: false, flushed: jest.fn().mockResolvedValue() }
        p2pEngine.stopping = false
        p2pEngine.peers = []
    })

    afterEach(async () => {
        jest.useRealTimers()
        try {
            await p2pEngine.stop()
        } catch (_) { /* ignore */ }
        jest.restoreAllMocks()
    })

    function createPeer(id, overrides = {}) {
        const socket = new EventEmitter()
        socket.destroyed = false
        socket.destroy = jest.fn(function destroy() {
            this.destroyed = true
        })
        socket.off = EventEmitter.prototype.off

        return {
            id,
            socket,
            batchSupport: false,
            cachedScore: 1000,
            rtt: 20,
            weight: 1,
            remoteWeight: 1,
            downloadBytesActive: 0,
            isLocal: jest.fn().mockReturnValue(false),
            getIP: jest.fn().mockReturnValue('1.2.3.4'),
            getID: jest.fn().mockReturnValue(id),
            sendError: jest.fn(),
            sendRequest: jest.fn(),
            sendBatchRequest: jest.fn(),
            ...overrides
        }
    }

    function collectStream(stream) {
        return new Promise((resolve, reject) => {
            const chunks = []
            stream.on('data', c => chunks.push(Buffer.from(c)))
            stream.on('end', () => resolve(Buffer.concat(chunks)))
            stream.on('error', reject)
        })
    }

    function waitForError(stream) {
        return new Promise(resolve => {
            stream.on('error', err => resolve(err))
        })
    }

    const flushTicks = async (n = 6) => {
        for (let i = 0; i < n; i++) {
            await new Promise(resolve => setImmediate(resolve))
        }
    }

    function scheduleChunks(engine, peer, chunks, expectedEnd = true) {
        peer.sendRequest.mockImplementation((reqId) => {
            Promise.resolve().then(async () => {
                for (const chunk of chunks) {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
                    engine.handleIncomingData(reqId, buf, peer)
                    await Promise.resolve()
                }
                if (expectedEnd) {
                    engine.handleIncomingEnd(reqId, peer)
                }
            })
        })
    }

    test('two racing peers never interleave bytes; loser is aborted', async () => {
        const peerA = createPeer('peer-a', { cachedScore: 2000 })
        const peerB = createPeer('peer-b', { cachedScore: 1000 })
        p2pEngine.peers = [peerA, peerB]

        const aChunks = ['AAAA', 'AAAA']
        const bChunks = ['BBBB', 'BBBB']
        const expectedSize = 8
        scheduleChunks(p2pEngine, peerA, aChunks)
        scheduleChunks(p2pEngine, peerB, bChunks)

        const hash = 'a'.repeat(40)
        const stream = p2pEngine.requestFile(hash, expectedSize, null, null, 0)
        const output = await collectStream(stream)

        const fullA = Buffer.from(aChunks.join(''))
        const fullB = Buffer.from(bChunks.join(''))
        expect(output.length).toBe(expectedSize)
        expect(output.equals(fullA) || output.equals(fullB)).toBe(true)

        const reqA = peerA.sendRequest.mock.calls[0][0]
        const reqB = peerB.sendRequest.mock.calls[0][0]
        const aAborted = peerA.sendError.mock.calls.some(c => c[0] === reqA && c[1] === 'Aborted')
        const bAborted = peerB.sendError.mock.calls.some(c => c[0] === reqB && c[1] === 'Aborted')
        expect(aAborted !== bAborted).toBe(true)
        expect(p2pEngine.requests.size).toBe(0)
    })

    test('winner mid-transfer error destroys the outer stream and aborts the loser', async () => {
        const peerA = createPeer('peer-a', { cachedScore: 2000 })
        const peerB = createPeer('peer-b', { cachedScore: 1000 })
        p2pEngine.peers = [peerA, peerB]

        peerA.sendRequest.mockImplementation((reqId) => {
            Promise.resolve().then(() => {
                p2pEngine.handleIncomingData(reqId, Buffer.from('PARTIAL'), peerA)
                p2pEngine.handleIncomingError(reqId, Buffer.from('boom'), peerA)
            })
        })

        const stream = p2pEngine.requestFile('b'.repeat(40), 10, null, null, 0)
        const err = await waitForError(stream)
        expect(err.message).toContain('boom')

        const reqA = peerA.sendRequest.mock.calls[0][0]
        const reqB = peerB.sendRequest.mock.calls[0][0]
        expect(peerB.sendError).toHaveBeenCalledWith(reqB, 'Aborted')
        expect(peerA.socket.destroy).toHaveBeenCalled()
        expect(p2pEngine.requests.size).toBe(0)
        expect(reqA).toBeDefined()
    })

    test('graceful cancel (HTTP won) does not penalize the seeder and stops retrying', async () => {
        const peerA = createPeer('peer-a')
        const peerB = createPeer('peer-b')
        p2pEngine.peers = [peerA, peerB]
        const penalizeSpy = jest.spyOn(p2pEngine, 'penalizePeer')

        peerA.sendRequest.mockImplementation(() => { /* hanging */ })
        peerB.sendRequest.mockImplementation(() => { /* hanging */ })

        const stream = p2pEngine.requestFile('c'.repeat(40), 10, null, null, 0)
        await flushTicks(2)
        expect(p2pEngine.requests.size).toBe(2)

        stream.isGracefulCancel = true
        stream.destroy()
        await flushTicks(4)

        expect(penalizeSpy).not.toHaveBeenCalled()
        expect(p2pEngine.requests.size).toBe(0)
        expect(peerA.sendError).toHaveBeenCalledWith(expect.any(Number), 'Aborted')
        expect(peerB.sendError).toHaveBeenCalledWith(expect.any(Number), 'Aborted')
    })

    test('single-peer immediate error on a resumed request is not treated as mid-transfer', async () => {
        const peer = createPeer('peer-a')
        p2pEngine.peers = [peer]
        const penalizeSpy = jest.spyOn(p2pEngine, 'penalizePeer')

        peer.sendRequest.mockImplementation((reqId) => {
            Promise.resolve().then(() => {
                p2pEngine.handleIncomingError(reqId, Buffer.from('empty'), peer)
            })
        })

        // startOffset > 0 used to make bytesReceived > 0 and falsely look mid-transfer.
        const stream = p2pEngine.requestFile('d'.repeat(40), 10, null, null, 4)
        const err = await waitForError(stream)
        expect(err.message).toContain('empty')
        expect(penalizeSpy).not.toHaveBeenCalled()
        expect(p2pEngine.requests.size).toBe(0)
    })

    test('request timeout sends MSG_ERROR Timeout and rejects the stream', async () => {
        jest.useFakeTimers()
        const peer = createPeer('peer-a')
        p2pEngine.peers = [peer]

        const stream = p2pEngine.requestFile('e'.repeat(40), 10, null, null, 0)
        const errPromise = waitForError(stream)
        await Promise.resolve()

        const reqId = peer.sendRequest.mock.calls[0][0]
        jest.advanceTimersByTime(30_000)

        const err = await errPromise
        expect(err.message).toContain('P2P Timeout')
        expect(peer.sendError).toHaveBeenCalledWith(reqId, 'Timeout')
        expect(p2pEngine.requests.size).toBe(0)
    })

    test('stop() destroys a hanging outer stream and clears pending state', async () => {
        const peerA = createPeer('peer-a')
        const peerB = createPeer('peer-b')
        p2pEngine.peers = [peerA, peerB]
        peerA.sendRequest.mockImplementation(() => {})
        peerB.sendRequest.mockImplementation(() => {})

        const stream = p2pEngine.requestFile('f'.repeat(40), 10, null, null, 0)
        const errPromise = waitForError(stream)
        await flushTicks(2)
        expect(p2pEngine.requests.size).toBe(2)

        await p2pEngine.stop()
        const err = await errPromise

        expect(err.message).toContain('P2P Engine stopped')
        expect(stream.destroyed).toBe(true)
        expect(p2pEngine.requests.size).toBe(0)
    })

    test('oversized peer payload is rejected with an error message', async () => {
        const peer = createPeer('peer-a')
        p2pEngine.peers = [peer]
        peer.sendRequest.mockImplementation((reqId) => {
            Promise.resolve().then(() => {
                p2pEngine.handleIncomingData(reqId, Buffer.alloc(1_048_590), peer)
            })
        })

        const stream = p2pEngine.requestFile('1'.repeat(40), 10, null, null, 0)
        const err = await waitForError(stream)

        expect(err.message).toContain('security limit')
        expect(peer.sendError).toHaveBeenCalledWith(expect.any(Number), expect.stringContaining('security limit'))
        expect(peer.socket.destroy).toHaveBeenCalled()
    })

    test('batching is skipped when hash is missing (must not crash flushBatches)', async () => {
        const peer = createPeer('peer-a', { batchSupport: true })
        p2pEngine.peers = [peer]

        const stream = p2pEngine.requestFile(null, 100, null, null, 0)
        const errPromise = waitForError(stream)
        await flushTicks(2)

        expect(peer.sendRequest).toHaveBeenCalled()
        expect(peer.sendBatchRequest).not.toHaveBeenCalled()
        const reqId = peer.sendRequest.mock.calls[0][0]
        p2pEngine.handleIncomingError(reqId, Buffer.from('done'), peer)
        const err = await errPromise
        expect(err.message).toContain('done')
    })

    test('batching with a valid hash queues and flushes a batch request', async () => {
        const peer = createPeer('peer-a', { batchSupport: true })
        p2pEngine.peers = [peer]
        peer.sendBatchRequest.mockImplementation((batch) => {
            Promise.resolve().then(() => {
                const reqId = batch[0].reqId
                p2pEngine.handleIncomingData(reqId, Buffer.from('HELLO'), peer)
                p2pEngine.handleIncomingEnd(reqId, peer)
            })
        })

        const hash = '2'.repeat(40)
        const stream = p2pEngine.requestFile(hash, 5, null, null, 0)
        const output = await collectStream(stream)

        expect(output.toString()).toBe('HELLO')
        expect(peer.sendRequest).not.toHaveBeenCalled()
        expect(peer.sendBatchRequest).toHaveBeenCalledWith(
            expect.arrayContaining([expect.objectContaining({ hash })])
        )
    })

    test('hash helper sanity check for winner data', () => {
        const data = Buffer.from('winner-data')
        const expected = crypto.createHash('sha1').update(data).digest('hex')
        expect(expected).toHaveLength(40)
    })
})
