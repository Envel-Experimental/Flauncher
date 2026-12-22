/** @jest-environment node */
'use strict'

const { PassThrough, Readable } = require('stream')

jest.mock('@core/configmanager', () => ({
    getDataDirectory: jest.fn().mockReturnValue('/mock/data'),
    getCommonDirectorySync: jest.fn().mockReturnValue('/mock/common'),
    getLauncherDirectorySync: jest.fn().mockReturnValue('/mock/launcher'),
    getP2PUploadEnabled: jest.fn().mockReturnValue(true),
    getLocalOptimization: jest.fn().mockReturnValue(true),
    getP2PUploadLimit: jest.fn().mockReturnValue(100)
}))

jest.mock('@network/PeerPersistence', () => ({ updatePeer: jest.fn() }))

jest.mock('@core/util/RateLimiter', () => {
    const { PassThrough: MockPassThrough } = require('stream')
    return {
        throttle: jest.fn(() => new MockPassThrough()),
        update: jest.fn()
    }
})

const PeerHandler = require('@network/PeerHandler')
const ConfigManager = require('@core/configmanager')
const fs = require('fs')

describe('PeerHandler - path security and partial upload credits', () => {
    let socket
    let engine
    let handler

    const MB = 1024 * 1024

    beforeEach(() => {
        socket = {
            on: jest.fn(),
            removeListener: jest.fn(),
            setTimeout: jest.fn(),
            write: jest.fn().mockReturnValue(true),
            destroy: jest.fn(),
            remoteAddress: '1.2.3.4',
            destroyed: false
        }
        engine = {
            isLocalIP: jest.fn().mockReturnValue(true),
            reportUploadStats: jest.fn(),
            onUploadFinished: jest.fn(),
            incrementUploadCountForIP: jest.fn(),
            decrementUploadCountForIP: jest.fn(),
            removePeer: jest.fn(),
            profile: { weight: 5 },
            activeUploads: 0,
            usageTracker: {
                getCredits: jest.fn().mockReturnValue(1000),
                reserve: jest.fn().mockReturnValue(true),
                refund: jest.fn()
            }
        }
        ConfigManager.getLocalOptimization.mockReturnValue(true)
        handler = new PeerHandler(socket, engine, { peer: { host: '1.2.3.4' } })
        handler.dataDirReal = '/mock/data'
        handler.commonDirReal = '/mock/common'
    })

    afterEach(() => {
        if (handler) {
            if (handler.metricsInterval) clearInterval(handler.metricsInterval)
            for (const upload of handler.uploads.values()) {
                if (upload.cleanup) upload.cleanup()
            }
        }
        jest.restoreAllMocks()
    })

    test('_isPathSecure blocks blacklisted names and extensions case-insensitively', () => {
        expect(handler._isPathSecure('/mock/data/CONFIG.JSON')).toBe(false)
        expect(handler._isPathSecure('/mock/data/assets/SECRETS.ENC')).toBe(false)
        expect(handler._isPathSecure('/mock/data/assets/FILE.TXT')).toBe(false)
        expect(handler._isPathSecure('/mock/data/assets/somefile.DAT')).toBe(false)
        expect(handler._isPathSecure('/mock/data/options.TXT')).toBe(false)
        expect(handler._isPathSecure('/mock/data/Assets/textures/test.png')).toBe(true)
        expect(handler._isPathSecure('/mock/data/pack.MCMETA')).toBe(true)
        expect(handler._isPathSecure('/mock/data/../outside/config.json')).toBe(false)
    })

    test('_isRealPathSecure re-applies leaf policy to resolved target', () => {
        expect(handler._isRealPathSecure('/mock/data/assets/textures/test.png')).toBe(true)
        expect(handler._isRealPathSecure('/mock/common/assets/test.jar')).toBe(true)
        // Case variants of blocked leaves are rejected too.
        expect(handler._isRealPathSecure('/mock/data/assets/Config.JSON')).toBe(false)
        expect(handler._isRealPathSecure('/mock/data/assets/SECRET.ENC')).toBe(false)
        expect(handler._isRealPathSecure('/mock/data/config.json')).toBe(false)
        expect(handler._isRealPathSecure('/mock/data/../outside/file.jar')).toBe(false)
    })

    test('executeRequest rejects a symlink inside a trusted root pointing at a blocked file', async () => {
        const sendErrorSpy = jest.spyOn(handler, 'sendError').mockImplementation()
        jest.spyOn(handler, '_isPathSecure').mockReturnValue(true)
        jest.spyOn(fs.promises, 'realpath').mockResolvedValue('/mock/data/assets/config.json')
        jest.spyOn(fs.promises, 'stat').mockResolvedValue({ size: 1024 })

        await handler.executeRequest(42, null, 'assets/test.jar', null, 0)

        expect(sendErrorSpy).toHaveBeenCalledWith(42, 'Not Found')
        expect(engine.usageTracker.reserve).not.toHaveBeenCalled()
    })

    test('executeRequest rejects a resume offset at or past EOF before reserving credits', async () => {
        const sendErrorSpy = jest.spyOn(handler, 'sendError').mockImplementation()
        jest.spyOn(handler, '_isPathSecure').mockReturnValue(true)
        jest.spyOn(fs.promises, 'realpath').mockResolvedValue('/mock/common/assets/test.jar')
        jest.spyOn(fs.promises, 'stat').mockResolvedValue({ size: 10 * MB })
        engine.isLocalIP.mockReturnValue(false)

        await handler.executeRequest(42, null, 'assets/test.jar', null, 10 * MB)

        expect(sendErrorSpy).toHaveBeenCalledWith(42, 'Invalid Range')
        expect(engine.usageTracker.reserve).not.toHaveBeenCalled()
    })

    test('executeRequest reserves only the remaining suffix and refunds unused partial credits', async () => {
        jest.spyOn(handler, '_isPathSecure').mockReturnValue(true)
        jest.spyOn(fs.promises, 'realpath').mockResolvedValue('/mock/common/assets/test.jar')
        jest.spyOn(fs.promises, 'stat').mockResolvedValue({ size: 10 * MB })
        engine.isLocalIP.mockReturnValue(false)

        const chunk = Buffer.alloc(MB, 0x41)
        const source = new Readable({
            read() {
                if (!this._pushed) {
                    this._pushed = true
                    this.push(chunk)
                } else {
                    this.push(null)
                }
            }
        })
        const readStreamSpy = jest.spyOn(fs, 'createReadStream').mockReturnValue(source)

        const startOffset = 4 * MB
        await handler.executeRequest(42, null, 'assets/test.jar', null, startOffset)

        expect(readStreamSpy).toHaveBeenCalledWith('/mock/common/assets/test.jar', { start: startOffset })
        expect(engine.usageTracker.reserve).toHaveBeenCalledWith(expect.any(String), 6)
        // 6 MB reserved, 1 MB sent => 5 MB returned.
        expect(engine.usageTracker.refund).toHaveBeenCalledWith(expect.any(String), 5)
    })
})
