/**
 * @jest-environment node
 */
const PeerHandler = require('@network/PeerHandler')
const limiter = require('@core/util/RateLimiter')
const { MSG_HELLO, MSG_PING, MSG_PONG } = require('@network/constants')
const EventEmitter = require('events')
const b4a = require('b4a')

// Mock Dependencies
jest.mock('@core/configmanager', () => ({
    getDataDirectory: jest.fn().mockReturnValue('/mock/data'),
    getCommonDirectorySync: jest.fn().mockReturnValue('/mock/common'),
    getLauncherDirectorySync: jest.fn().mockReturnValue('/mock/launcher'),
    getP2PUploadEnabled: jest.fn().mockReturnValue(true),
    getLocalOptimization: jest.fn().mockReturnValue(true)
}))

jest.mock('@network/PeerPersistence', () => ({
    updatePeer: jest.fn()
}))
jest.mock('@network/TrafficState', () => ({
    incrementDownloads: jest.fn(),
    decrementDownloads: jest.fn()
}))

class MockSocket extends EventEmitter {
    constructor() {
        super()
        this.destroyed = false
        this.remoteAddress = '1.2.3.4'
        this.remotePort = 1234
    }
    write(data) {
        this.emit('sent', data)
    }
    destroy() {
        this.destroyed = true
        this.emit('close')
    }
    setTimeout() {}
}

// Flush the deferred chunk processing (scheduled via setImmediate in PeerHandler)
const flushProcessing = () => new Promise(resolve => setImmediate(resolve))

describe('PeerHandler', () => {
    let socket
    let engine
    let handler

    beforeEach(() => {
        jest.resetModules()
        socket = new MockSocket()
        engine = {
            removePeer: jest.fn(),
            onPeerRTTUpdate: jest.fn(),
            isLocalIP: jest.fn().mockReturnValue(false),
            profile: { weight: 5 },
            usageTracker: { getCredits: jest.fn().mockReturnValue(1000) }
        }
        handler = new PeerHandler(socket, engine, { peer: { host: '1.2.3.4' } })
        
        if (handler.metricsInterval) clearInterval(handler.metricsInterval)
    })

    afterEach(() => jest.restoreAllMocks())

    test('Preserves the resume offset across the wire', async () => {
        engine.isLocalIP.mockReturnValue(true)
        engine.queueRequest = jest.fn()
        const hash = 'a'.repeat(40)
        const sent = jest.spyOn(socket, 'write')
        handler.sendRequest(7, hash, null, null, 123)
        await handler.handleRequest(7, sent.mock.calls[0][0].subarray(9))
        expect(engine.queueRequest).toHaveBeenCalledWith(handler, 7, hash, null, null, 123)
    })

    test('LAN requests still use the shared disk queue', async () => {
        engine.isLocalIP.mockReturnValue(true)
        engine.queueRequest = jest.fn()
        const hash = 'a'.repeat(40)
        await handler.handleRequest(7, Buffer.from(hash))
        expect(engine.queueRequest).toHaveBeenCalledWith(handler, 7, hash, null, null, 0)
        expect(engine.usageTracker.getCredits).not.toHaveBeenCalled()
    })

    test('shares an in-flight hash and permits a retry after a read error', async () => {
        const fs = require('fs')
        const { PassThrough, Readable } = require('stream')
        jest.spyOn(fs.promises, 'stat').mockResolvedValue({ mtimeMs: 1, size: 3 })
        const input = new PassThrough()
        const read = jest.spyOn(fs, 'createReadStream').mockReturnValueOnce(input).mockImplementation(() => Readable.from([Buffer.from('abc')]))
        const calculate = () => handler._calculateFileHash('shared.jar', 'sha1')
        const results = Promise.allSettled([calculate(), calculate()])
        await flushProcessing()
        expect(read).toHaveBeenCalledTimes(1)
        input.destroy(new Error('read failed'))
        expect((await results).map(r => r.status)).toEqual(['rejected', 'rejected'])
        await expect(calculate()).resolves.toBe('a9993e364706816aba3e25717850c26c9cd0d89d')
        expect(read).toHaveBeenCalledTimes(2)
    })

    test.each(['drain', 'disconnect'])('keeps the upload alive after file EOF until %s', async mode => {
        const fs = require('fs')
        const { Readable, Transform } = require('stream')
        const input = Readable.from([Buffer.from('abc')])
        let release
        const output = new Transform({ transform(chunk, enc, cb) { release = () => cb(null, chunk) } })
        jest.spyOn(limiter, 'throttle').mockReturnValue(output)
        jest.spyOn(fs.promises, 'realpath').mockResolvedValue('/mock/common/test.jar')
        jest.spyOn(fs.promises, 'stat').mockResolvedValue({ size: 3 })
        jest.spyOn(fs, 'createReadStream').mockReturnValue(input)
        handler._isPathSecure = handler._isRealPathSecure = () => true
        handler.sendEnd = jest.fn()
        handler.sendData = jest.fn().mockReturnValue(false)
        engine.usageTracker.reserve = () => true
        engine.usageTracker.refund = jest.fn()
        engine.incrementUploadCountForIP = jest.fn()
        engine.decrementUploadCountForIP = jest.fn()
        const done = handler.executeRequest(1, null, 'test.jar', null)
        await flushProcessing()
        expect(input.readableEnded).toBe(true)
        expect(handler.uploads.size).toBe(1)
        expect(handler.sendEnd).not.toHaveBeenCalled()
        if (mode === 'disconnect') socket.destroy()
        else {
            release()
            await flushProcessing()
            expect(handler.sendData).toHaveBeenCalledTimes(1)
            expect(handler.sendEnd).not.toHaveBeenCalled()
            expect(handler.uploads.size).toBe(1)
            socket.emit('drain')
        }
        await done
        expect(handler.sendEnd).toHaveBeenCalledTimes(mode === 'drain' ? 1 : 0)
        expect(handler.sendData).toHaveBeenCalledTimes(mode === 'drain' ? 1 : 0)
        expect(handler.uploads.size).toBe(0)
        expect(engine.decrementUploadCountForIP).toHaveBeenCalledTimes(1)
    })

    test('should handle MSG_PING and respond with MSG_PONG', async () => {
        const spyWrite = jest.spyOn(socket, 'write')
        
        const header = b4a.alloc(9)
        header[0] = MSG_PING
        header.writeUInt32BE(789, 1)
        header.writeUInt32BE(0, 5)

        socket.emit('data', header)
        await flushProcessing()
        
        const pongCall = spyWrite.mock.calls.find(call => call[0][0] === MSG_PONG)
        expect(pongCall).toBeDefined()
        expect(pongCall[0].readUInt32BE(1)).toBe(789)
    })

    test('should handle MSG_HELLO', async () => {
        const payload = b4a.alloc(2)
        payload.writeUInt8(30, 0)
        payload.writeUInt8(0x01, 1)

        const header = b4a.alloc(9)
        header[0] = MSG_HELLO
        header.writeUInt32BE(0, 1)
        header.writeUInt32BE(payload.length, 5)

        socket.emit('data', b4a.concat([header, payload]))
        await flushProcessing()
        
        expect(handler.remoteWeight).toBe(30)
        expect(handler.batchSupport).toBe(true)
    })

    test('should handle fragmented header and body', async () => {
        const header = b4a.alloc(9)
        header[0] = MSG_PING
        header.writeUInt32BE(1, 1)
        header.writeUInt32BE(0, 5)

        // Send byte by byte
        for (let i = 0; i < header.length; i++) {
            socket.emit('data', header.subarray(i, i + 1))
        }
        await flushProcessing()
        
        expect(handler.chunksLen).toBe(0)
    })
})
