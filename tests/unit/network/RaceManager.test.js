/** @jest-environment node */
const { PassThrough, Readable } = require('stream')
const crypto = require('crypto')

describe('RaceManager - High Fidelity Tests', () => {
    let RaceManager
    let P2PEngine
    let ConfigManager
    let TrafficState
    let HashVerifierStream

    beforeEach(() => {
        jest.resetModules()
        jest.useFakeTimers()

        // Mock P2PEngine (Singleton)
        jest.doMock('@network/P2PEngine', () => ({
            requestFile: jest.fn(),
            getLoadStatus: jest.fn().mockReturnValue('normal'),
            peers: [{ id: 'peer1' }],
            once: jest.fn(),
            off: jest.fn(),
            getNetworkInfo: jest.fn().mockReturnValue({ downloaded: 0, uploaded: 0 }),
            emit: jest.fn()
        }))

        // Mock ConfigManager
        jest.doMock('@core/configmanager', () => ({
            getP2POnlyMode: jest.fn().mockReturnValue(false),
            getNoServers: jest.fn().mockReturnValue(false),
            getSettings: jest.fn().mockReturnValue({
                deliveryOptimization: { globalOptimization: true }
            })
        }))

        // Mock TrafficState
        jest.doMock('@network/TrafficState', () => ({
            isBusy: jest.fn().mockReturnValue(false),
            incrementDownloads: jest.fn(),
            decrementDownloads: jest.fn()
        }))

        // Real HashVerifierStream
        HashVerifierStream = require('@network/HashVerifierStream')
        jest.doMock('@network/HashVerifierStream', () => HashVerifierStream)

        // Mock NodeAdapter
        jest.doMock('@network/NodeAdapter', () => ({
            boostWeight: jest.fn(),
            boostPriority: jest.fn()
        }))

        // Mock isDev
        jest.doMock('@core/isdev', () => true)

        // Mock global fetch
        global.fetch = jest.fn()

        RaceManager = require('@network/RaceManager')
        P2PEngine = require('@network/P2PEngine')
        ConfigManager = require('@core/configmanager')
        TrafficState = require('@network/TrafficState')
    })

    afterEach(() => {
        if (RaceManager.successFlushTimer) clearTimeout(RaceManager.successFlushTimer)
        if (RaceManager.failureFlushTimer) clearTimeout(RaceManager.failureFlushTimer)
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    const createMockRequest = (url, hash = null) => ({
        url,
        headers: {
            get: jest.fn(key => {
                if (key === 'X-File-Hash') return hash
                return null
            })
        }
    })

    test.each([null, 'a'.repeat(40)])('Chromium streams assets without Node fetch (hash: %s)', async hash => {
        const response = { ok: true, body: new PassThrough() }
        const session = { fetch: jest.fn().mockResolvedValue(response) }
        RaceManager.useDownloadSession(session)
        P2PEngine.requestFile.mockReturnValue(new PassThrough())
        const req = createMockRequest('mc-asset://libraries.minecraft.net/test.jar', hash)
        const controller = new AbortController()
        req.signal = controller.signal
        await expect(RaceManager.handle(req)).resolves.toBe(response)
        expect(global.fetch).not.toHaveBeenCalled()
        expect(session.fetch).toHaveBeenCalledWith('https://libraries.minecraft.net/test.jar', expect.objectContaining({ credentials: 'omit', cache: 'no-store' }))
        const headers = new Headers(session.fetch.mock.calls[0][1].headers)
        expect(headers.has('origin')).toBe(false)
        expect(headers.has('referer')).toBe(false)
        controller.abort()
        expect(session.fetch.mock.calls[0][1].signal.aborted).toBe(true)
    })

    test('Cancels HTTP error bodies before retry', async () => {
        const cancel = jest.fn().mockResolvedValue(undefined)
        global.fetch.mockResolvedValue({ ok: false, status: 503, body: { cancel } })
        P2PEngine.getLoadStatus.mockReturnValue('overloaded')
        await expect(RaceManager.handle(createMockRequest('https://files.com/test.jar', 'a'.repeat(40)))).rejects.toThrow()
        expect(cancel).toHaveBeenCalledTimes(1)
    })

    test('Does not start a late peer request after HTTP wins', async () => {
        P2PEngine.peers = []
        global.fetch.mockResolvedValue({ ok: true, body: new PassThrough() })
        await RaceManager.handle(createMockRequest('https://files.com/file', 'a'.repeat(40)))
        P2PEngine.once.mock.calls[0][1]()
        await Promise.resolve()
        expect(P2PEngine.requestFile).not.toHaveBeenCalled()
    })

    test.each(['bytes 3-5/6', 'bytes 2-5/6'])('Checks resumed range %s', async range => {
        const req = new Request('https://files.com/file', { headers: {
            'X-File-Hash': 'a'.repeat(40), 'X-Start-Offset': '3', 'X-Expected-Size': '6', 'X-Skip-P2P': 'true'
        } })
        const res = new Response('def', { status: 206, headers: { 'Content-Range': range } })
        global.fetch.mockResolvedValue(res)
        const result = RaceManager.handle(req, require('crypto').createHash('sha1').update('abc'))
        if (range === 'bytes 3-5/6') await expect(result).resolves.toBe(res)
        else await expect(result).rejects.toThrow('Invalid Content-Range')
        expect(global.fetch.mock.calls[0][1].headers.Range).toBe('bytes=3-')
    })

    test('Verifies resumed peer data against the full hash', async () => {
        jest.useRealTimers()
        const crypto = require('crypto')
        const hash = crypto.createHash('sha1').update('abcdef').digest('hex')
        const req = new Request('https://files.com/file', { headers: {
            'X-File-Hash': hash, 'X-Start-Offset': '3', 'X-Expected-Size': '6'
        } })
        ConfigManager.getP2POnlyMode.mockReturnValue(true)
        P2PEngine.requestFile.mockReturnValue(new PassThrough().end('def'))
        const res = await RaceManager.handle(req, crypto.createHash('sha1').update('abc'))
        expect(P2PEngine.requestFile.mock.calls[0][4]).toBe(3)
        expect(res.startOffset).toBe(3)
        let data = ''
        for await (const chunk of res.p2pStream) data += chunk
        expect(data).toBe('def')
    })

    test('P2P response reports startOffset=0 when requested offset is at or past expected size', async () => {
        jest.useRealTimers()
        const crypto = require('crypto')
        const hash = crypto.createHash('sha1').update('abcdef').digest('hex')
        const req = new Request('https://files.com/file', { headers: {
            'X-File-Hash': hash, 'X-Start-Offset': '6', 'X-Expected-Size': '6'
        } })
        ConfigManager.getP2POnlyMode.mockReturnValue(true)
        P2PEngine.requestFile.mockReturnValue(new PassThrough().end('abcdef'))

        const res = await RaceManager.handle(req, crypto.createHash('sha1').update('abcdef'))

        expect(P2PEngine.requestFile.mock.calls[0][4]).toBe(0)
        expect(res.startOffset).toBe(0)
        for await (const chunk of res.p2pStream) { /* drain */ }
    })

    test('Global P2P timeout destroys the orphaned source stream', async () => {
        const hash = 'a'.repeat(40)
        const req = new Request('https://files.com/file', { headers: {
            'X-File-Hash': hash, 'X-Expected-Size': '6'
        } })
        ConfigManager.getP2POnlyMode.mockReturnValue(true)
        const source = new PassThrough()
        P2PEngine.requestFile.mockReturnValue(source)

        const resultPromise = RaceManager.handle(req)
        await Promise.resolve()
        await Promise.resolve()
        jest.advanceTimersByTime(60000)

        await expect(resultPromise).rejects.toThrow(/Global P2P Timeout/)
        expect(source.destroyed).toBe(true)
    })

    test('Destroying the verifier early cancels the underlying P2P source', async () => {
        const crypto = require('crypto')
        const hash = crypto.createHash('sha1').update('abcdef').digest('hex')
        const req = new Request('https://files.com/file', { headers: {
            'X-File-Hash': hash, 'X-Expected-Size': '6'
        } })
        ConfigManager.getP2POnlyMode.mockReturnValue(true)
        const source = new PassThrough()
        P2PEngine.requestFile.mockReturnValue(source)

        const resultPromise = RaceManager.handle(req)
        await Promise.resolve()
        source.push('abc')
        source.emit('readable')
        const res = await resultPromise

        const closed = new Promise(resolve => res.p2pStream.once('close', resolve))
        res.p2pStream.destroy()
        await closed

        expect(source.destroyed).toBe(true)
    })

    describe('Racing Logic (The Heart)', () => {
        
        test('Scenario: HTTP wins quickly, P2P is canceled', async () => {
            const hash = crypto.randomBytes(20).toString('hex')
            const mockReq = createMockRequest('https://files.com/test.jar', hash)
            
            const httpStream = new PassThrough()
            global.fetch.mockResolvedValue({
                ok: true,
                body: httpStream
            })

            const p2pStream = new PassThrough()
            P2PEngine.requestFile.mockReturnValue(p2pStream)
            const p2pDestroySpy = jest.spyOn(p2pStream, 'destroy')

            const resultPromise = RaceManager.handle(mockReq)
            
            // Advance microtasks
            await Promise.resolve()
            await Promise.resolve()
            
            const result = await resultPromise
            expect(result.ok).toBe(true)
            expect(p2pDestroySpy).toHaveBeenCalled()
        })

        test('Scenario: P2P Discovery Grace Period', async () => {
            const hash = crypto.randomBytes(20).toString('hex')
            const mockReq = createMockRequest('https://files.com/test.jar', hash)
            
            global.fetch.mockReturnValue(new Promise(() => {}))

            // Mock 0 peers initially
            P2PEngine.peers = []
            let peerCallback
            P2PEngine.once.mockImplementation((event, cb) => {
                if (event === 'peer_added') peerCallback = cb
            })

            // Mock requestFile to return a stream when called
            const p2pStream = new PassThrough()
            P2PEngine.requestFile.mockReturnValue(p2pStream)

            const resultPromise = RaceManager.handle(mockReq)
            
            // Discovery wait starts
            await Promise.resolve()
            expect(P2PEngine.requestFile).not.toHaveBeenCalled()

            // Simulate peer discovery
            P2PEngine.peers = [{ id: 'peer1' }]
            if (peerCallback) peerCallback()

            // Wait for discovery promise to resolve and handle to continue
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
            
            expect(P2PEngine.requestFile).toHaveBeenCalled()
            
            // Emit data
            p2pStream.emit('readable')
            
            const result = await resultPromise
            expect(result.ok).toBe(true)
            expect(result.p2pStream).toBeDefined()
        })
    })

    describe('Integrity & Security', () => {
        
        test('Scenario: P2P Hash Mismatch', async () => {
            jest.useRealTimers()
            try {
                const originalData = Buffer.from('correct data')
                const corruptData = Buffer.from('corrupt data')
                const correctHash = crypto.createHash('sha1').update(originalData).digest('hex')
                
                const mockReq = createMockRequest('https://files.com/test.jar', correctHash)
                global.fetch.mockReturnValue(new Promise(() => {}))

                const p2pStream = new PassThrough()
                P2PEngine.requestFile.mockReturnValue(p2pStream)

                const resultPromise = RaceManager.handle(mockReq)
                
                await Promise.resolve()
                p2pStream.emit('readable')
                const result = await resultPromise
                
                const verifierStream = result.p2pStream
                
                // Listen for error
                let caughtError
                verifierStream.on('error', err => caughtError = err)
                
                // Push data
                p2pStream.push(corruptData)
                p2pStream.push(null)

                // Wait for flush
                await new Promise(resolve => verifierStream.on('close', resolve))

                expect(caughtError.code).toBe('HASH_MISMATCH')
            } finally {
                jest.useFakeTimers()
            }
        })

        test('Scenario: P2P Only Mode enforcement', async () => {
            ConfigManager.getP2POnlyMode.mockReturnValue(true)
            
            const mockReq = createMockRequest('https://minecraft.net/download/hash', 'hash')
            
            const p2pStream = new PassThrough()
            P2PEngine.requestFile.mockReturnValue(p2pStream)

            const resultPromise = RaceManager.handle(mockReq)
            
            await Promise.resolve()
            // Fail P2P
            p2pStream.emit('error', new Error('No Peers'))
            
            await expect(resultPromise).rejects.toThrow()
            expect(global.fetch).not.toHaveBeenCalled()
        })
    })

    describe('Resource Management', () => {
        test('Scenario: Loser cleanup on fast winner', async () => {
            const hash = crypto.randomBytes(20).toString('hex')
            const mockReq = createMockRequest('https://files.com/test.jar', hash)

            const p2pStream = new PassThrough()
            P2PEngine.requestFile.mockReturnValue(p2pStream)

            let abortSignal
            global.fetch.mockImplementation((url, options) => {
                abortSignal = options.signal
                return new Promise(() => {})
            })

            const resultPromise = RaceManager.handle(mockReq)

            await Promise.resolve()
            p2pStream.emit('readable')

            await resultPromise

            expect(abortSignal.aborted).toBe(true)
        })

        test('HTTP win clears the global P2P timeout and detaches its listeners', async () => {
            const hash = crypto.randomBytes(20).toString('hex')
            const mockReq = createMockRequest('https://files.com/test.jar', hash)

            const p2pStream = new PassThrough()
            P2PEngine.requestFile.mockReturnValue(p2pStream)
            global.fetch.mockResolvedValue({ ok: true, body: new PassThrough() })

            const resultPromise = RaceManager.handle(mockReq)
            await Promise.resolve()
            await Promise.resolve()
            const result = await resultPromise

            expect(result.ok).toBe(true)
            expect(p2pStream.isGracefulCancel).toBe(true)
            expect(jest.getTimerCount()).toBe(0)
            expect(p2pStream.listenerCount('readable')).toBe(0)
            expect(p2pStream.listenerCount('error')).toBe(1)
        })

        // ── REGRESSION: isGracefulCancel prevents false seeder penalty ─────────

        test('REGRESSION: P2P stream gets isGracefulCancel=true when HTTP wins', async () => {
            // Before fix: RaceManager.handle() called globalP2PStream.destroy() without
            // setting isGracefulCancel. P2PEngine saw a mid-transfer abort and penalized
            // the seeder even though it was working fine.
            // After fix: isGracefulCancel=true tells P2PEngine to skip penalizePeer().
            const hash = crypto.randomBytes(20).toString('hex')
            const mockReq = createMockRequest('https://files.com/test.jar', hash)

            const p2pStream = new PassThrough()
            P2PEngine.requestFile.mockReturnValue(p2pStream)

            // HTTP resolves immediately
            global.fetch.mockResolvedValue({ ok: true, body: new PassThrough() })

            const resultPromise = RaceManager.handle(mockReq)
            await Promise.resolve()
            await Promise.resolve()

            await resultPromise

            // P2P stream was destroyed — verify it had isGracefulCancel set BEFORE destroy
            expect(p2pStream.isGracefulCancel).toBe(true)
        })
    })

    describe('Null hash safety', () => {
        test('logSuccess handles null hash gracefully', () => {
            expect(() => RaceManager.logSuccess(null)).not.toThrow()
        })

        test('logFailure handles null hash and relPath gracefully', () => {
            expect(() => RaceManager.logFailure(null, null, 'Some error')).not.toThrow()
        })
    })
})
