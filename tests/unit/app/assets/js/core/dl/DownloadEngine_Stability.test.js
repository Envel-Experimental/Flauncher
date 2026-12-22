/** @jest-environment node */

const path = require('path')
const os = require('os')
const fs = require('fs/promises')
const fsSync = require('fs')
const crypto = require('crypto')
const { Readable } = require('stream')

// Mock only external dependencies; filesystem and stream.promises.pipeline stay real.
jest.mock('@core/util/LoggerUtil', () => ({
    LoggerUtil: {
        getLogger: jest.fn(() => ({
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn()
        }))
    }
}))

jest.mock('@core/util/NodeUtil', () => ({
    ensureDecodedPath: jest.fn(p => p),
    sleep: jest.fn().mockResolvedValue()
}))

jest.mock('@core/util/Analytics', () => ({ capture: jest.fn() }))

let mockDataDir = ''
jest.mock('@core/configmanager', () => ({
    getDataDirectory: jest.fn(() => mockDataDir),
    getCommonDirectory: jest.fn(() => Promise.resolve('')),
    getCommonDirectorySync: jest.fn(() => ''),
    getLauncherDirectorySync: jest.fn(() => ''),
    getP2PUploadEnabled: jest.fn().mockReturnValue(true),
    getLocalOptimization: jest.fn().mockReturnValue(true),
    getNoServers: jest.fn().mockReturnValue(false),
    getNoMojang: jest.fn().mockReturnValue(false),
    getP2POnlyMode: jest.fn().mockReturnValue(false),
    isLoaded: jest.fn().mockReturnValue(true),
    getP2PUploadLimit: jest.fn().mockReturnValue(100)
}))

jest.mock('@network/P2PEngine', () => ({
    start: jest.fn().mockResolvedValue(),
    getOptimalConcurrency: jest.fn(limit => limit),
    peers: [],
    stop: jest.fn().mockResolvedValue()
}))

jest.mock('@network/RaceManager', () => ({
    handle: jest.fn()
}))

jest.mock('@network/MirrorManager', () => ({
    reportSuccess: jest.fn(),
    reportFailure: jest.fn(),
    getSortedMirrors: jest.fn().mockReturnValue([]),
    isMirrorUrl: jest.fn().mockReturnValue(false)
}))

jest.mock('@network/config', () => ({ DISTRO_PUB_KEYS: [] }))
jest.mock('@core/util/SignatureUtils', () => ({ verifyDistribution: jest.fn().mockReturnValue(true) }))

const DownloadEngine = require('@core/dl/DownloadEngine')
const RaceManager = require('@network/RaceManager')
const P2PEngine = require('@network/P2PEngine')

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex')

function nodeStream(chunks) {
    let index = 0
    return new Readable({
        read() {
            if (index < chunks.length) this.push(chunks[index++])
            else this.push(null)
        }
    })
}

function stalledStream(firstChunk) {
    let sent = false
    return new Readable({
        read() {
            if (!sent) {
                sent = true
                this.push(firstChunk)
            }
            // Intentionally never push(null): simulates a peer that stops sending.
        }
    })
}

function webStream(chunks) {
    return Readable.toWeb(nodeStream(chunks))
}

describe('DownloadEngine - stability integration', () => {
    let tmpDir
    let targetPath
    let fullData
    let hash

    const createAsset = (overrides = {}) => ({
        id: 'test-asset',
        path: targetPath,
        url: 'https://mirror.nikita.best/assets/test.jar',
        size: fullData.length,
        algo: 'sha1',
        hash,
        maxAttempts: 1,
        ...overrides
    })

    beforeEach(async () => {
        jest.clearAllMocks()
        P2PEngine.peers = []
        P2PEngine.getOptimalConcurrency.mockImplementation(limit => limit)
        if (global.__RESET_DL_ENGINE_COUNTERS__) global.__RESET_DL_ENGINE_COUNTERS__()

        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helios-dl-stability-'))
        mockDataDir = tmpDir
        targetPath = path.join(tmpDir, 'assets', 'object', 'test.jar')
        fullData = Buffer.from('FLauncher download stability integration payload ' + 'x'.repeat(512))
        hash = sha1(fullData)
    })

    afterEach(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true })
    })

    test('HTTP 206 resumes from actual partial .tmp offset', async () => {
        const prefixLen = 16
        await fs.mkdir(path.dirname(targetPath), { recursive: true })
        await fs.writeFile(targetPath + '.tmp', fullData.subarray(0, prefixLen))

        RaceManager.handle.mockResolvedValue({
            ok: true,
            status: 206,
            body: webStream([fullData.subarray(prefixLen)])
        })

        const asset = createAsset()
        const result = await DownloadEngine.downloadFile(asset)

        expect(result).toEqual(expect.objectContaining({ source: 'http', bytes: fullData.length }))
        expect(await fs.readFile(targetPath)).toEqual(fullData)
        await expect(fs.access(targetPath + '.tmp')).rejects.toThrow()

        const req = RaceManager.handle.mock.calls[0][0]
        expect(req.headers.get('X-Start-Offset')).toBe(String(prefixLen))
    })

    test('HTTP 200 fallback overwrites partial .tmp instead of corrupting it', async () => {
        await fs.mkdir(path.dirname(targetPath), { recursive: true })
        await fs.writeFile(targetPath + '.tmp', fullData.subarray(0, 16))

        RaceManager.handle.mockResolvedValue({
            ok: true,
            status: 200,
            body: webStream([fullData])
        })

        const asset = createAsset()
        const result = await DownloadEngine.downloadFile(asset)

        expect(result).toEqual(expect.objectContaining({ source: 'http', bytes: fullData.length }))
        expect(await fs.readFile(targetPath)).toEqual(fullData)
    })

    test('P2P response with startOffset=0 overwrites partial .tmp', async () => {
        await fs.mkdir(path.dirname(targetPath), { recursive: true })
        await fs.writeFile(targetPath + '.tmp', fullData.subarray(0, 16))

        RaceManager.handle.mockResolvedValue({
            ok: true,
            status: 200,
            p2pStream: nodeStream([fullData]),
            startOffset: 0
        })

        const asset = createAsset()
        const result = await DownloadEngine.downloadFile(asset)

        expect(result).toEqual(expect.objectContaining({ source: 'p2p', bytes: fullData.length }))
        expect(await fs.readFile(targetPath)).toEqual(fullData)
        const req = RaceManager.handle.mock.calls[0][0]
        expect(req.headers.get('X-Start-Offset')).toBe('16')
    })

    test('P2P response with startOffset=N appends suffix to partial .tmp', async () => {
        const prefixLen = 16
        await fs.mkdir(path.dirname(targetPath), { recursive: true })
        await fs.writeFile(targetPath + '.tmp', fullData.subarray(0, prefixLen))

        RaceManager.handle.mockResolvedValue({
            ok: true,
            status: 200,
            p2pStream: nodeStream([fullData.subarray(prefixLen)]),
            startOffset: prefixLen
        })

        const asset = createAsset()
        const result = await DownloadEngine.downloadFile(asset)

        expect(result).toEqual(expect.objectContaining({ source: 'p2p', bytes: fullData.length }))
        expect(await fs.readFile(targetPath)).toEqual(fullData)
    })

    test('aborts a stalled transfer and cleans up counters/timers', async () => {
        RaceManager.handle.mockResolvedValue({
            ok: true,
            status: 200,
            p2pStream: stalledStream(fullData.subarray(0, 4)),
            startOffset: 0
        })

        const asset = createAsset({ stallTimeoutMs: 40 })
        const started = Date.now()

        await expect(DownloadEngine.downloadFile(asset)).rejects.toMatchObject({
            code: 'DOWNLOAD_STALLED'
        })
        expect(Date.now() - started).toBeGreaterThanOrEqual(35)

        // A subsequent download must not be blocked by a leaked activeWrites counter.
        RaceManager.handle.mockResolvedValue({
            ok: true,
            status: 200,
            p2pStream: nodeStream([fullData]),
            startOffset: 0
        })
        const retry = await DownloadEngine.downloadFile(createAsset())
        expect(retry).toEqual(expect.objectContaining({ source: 'p2p', bytes: fullData.length }))
        expect(await fs.readFile(targetPath)).toEqual(fullData)
    })

    test('hash mismatch deletes temporary file and rejects', async () => {
        const bad = Buffer.alloc(fullData.length, 0x41)
        RaceManager.handle.mockResolvedValue({
            ok: true,
            status: 200,
            p2pStream: nodeStream([bad]),
            startOffset: 0
        })

        const asset = createAsset()
        await expect(DownloadEngine.downloadFile(asset)).rejects.toThrow(/Validation failed/)

        await expect(fs.access(targetPath + '.tmp')).rejects.toThrow()
        await expect(fs.access(targetPath)).rejects.toThrow()
    })

    test('downloadQueue returns received bytes for a successful P2P download', async () => {
        P2PEngine.peers = [{ id: 'peer-1' }]
        RaceManager.handle.mockResolvedValue({
            ok: true,
            status: 200,
            p2pStream: nodeStream([fullData]),
            startOffset: 0
        })

        const asset = createAsset()
        const totals = await DownloadEngine.downloadQueue([asset])

        expect(totals[asset.id]).toBe(fullData.length)
        expect(await fs.readFile(targetPath)).toEqual(fullData)
        expect(fsSync.existsSync(targetPath + '.tmp')).toBe(false)
    })
})
