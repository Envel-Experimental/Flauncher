// Mock dependencies
const mockDownloadFile = jest.fn().mockResolvedValue()
jest.mock('../../../../../../../app/assets/js/core/dl/DownloadEngine', () => ({
    downloadFile: mockDownloadFile
}))

jest.mock('../../../../../../../app/assets/js/core/util/LoggerUtil', () => ({
    LoggerUtil: {
        getLogger: () => ({
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn()
        })
    }
}))

jest.mock('../../../../../../../network/MirrorManager', () => ({
    init: jest.fn().mockResolvedValue(),
    getSortedMirrors: jest.fn().mockReturnValue([
        { assets: 'http://mirror/assets', version_manifest: 'http://mirror/manifest' }
    ]),
    isMirrorUrl: jest.fn().mockReturnValue(true)
}))

jest.mock('../../../../../../../app/assets/js/core/util/SignatureUtils', () => ({
    verifyDistribution: jest.fn().mockReturnValue(true)
}))

const mockFs = {
    readFile: jest.fn(),
    writeFile: jest.fn(),
    mkdir: jest.fn(),
    access: jest.fn()
}
jest.mock('fs/promises', () => mockFs)

const { MojangIndexProcessor } = require('../../../../../../../app/assets/js/core/dl/MojangIndexProcessor')

describe('MojangIndexProcessor', () => {
    const commonDir = '/mock/common'
    const version = '1.20.1'
    let processor

    beforeEach(() => {
        jest.clearAllMocks()
        processor = new MojangIndexProcessor(commonDir, version)
        global.fetch = jest.fn()
    })

    it('falls back from a stale mirror to the exact asset index revision', async () => {
        const sha1 = '380c389a7e48a66c5d32e4a2c5f24d2baded9393'
        const url = 'https://cdn-fox.envel.top/mirror/assets/indexes/5.json'
        const pinned = `https://piston-meta.mojang.com/v1/packages/${sha1}/5.json`
        mockFs.readFile.mockResolvedValue('{}')
        for (const source of [url, pinned]) {
            await processor.loadAssetIndex({ assetIndex: { id: '5', sha1, url: source, size: 413267 } })
            expect(mockDownloadFile).toHaveBeenLastCalledWith(expect.objectContaining({
                url: source, hash: sha1, size: 413267, fallbackUrls: source === pinned ? [] : [pinned]
            }))
        }
    })

    describe('loadVersionManifest', () => {
        it('should download and parse the version manifest', async () => {
            const mockManifest = { versions: [{ id: '1.20.1' }] }
            mockFs.readFile.mockResolvedValue(JSON.stringify(mockManifest))
            
            const result = await processor.loadVersionManifest()
            
            expect(mockDownloadFile).toHaveBeenCalled()
            expect(result).toEqual(mockManifest)
        })

        it('should fallback to cache if download fails', async () => {
            mockDownloadFile.mockRejectedValueOnce(new Error('Network fail'))
            const mockManifest = { versions: [{ id: 'cached' }] }
            mockFs.access.mockResolvedValue() // Cache exists
            mockFs.readFile.mockResolvedValue(JSON.stringify(mockManifest))
            
            const result = await processor.loadVersionManifest()
            
            expect(result.versions[0].id).toBe('cached')
        })
    })

    describe('getMirrorManifest', () => {
        it('should fetch and cache mirror manifest', async () => {
            const mockManifest = { versions: [] }
            global.fetch.mockImplementation((url) => {
                if (url.endsWith('.sig')) {
                    return Promise.resolve({
                        ok: true,
                        text: jest.fn().mockResolvedValue('mock-signature')
                    })
                }
                return Promise.resolve({
                    ok: true,
                    arrayBuffer: jest.fn().mockResolvedValue(Buffer.from(JSON.stringify(mockManifest)))
                })
            })

            const mirror = { version_manifest: 'http://mirror/v1' }
            const result = await processor.getMirrorManifest(mirror)
            
            expect(result).toEqual(mockManifest)
            expect(global.fetch).toHaveBeenCalledWith('http://mirror/v1')
            expect(global.fetch).toHaveBeenCalledWith('http://mirror/v1.sig')
            
            // Second call should use cache
            await processor.getMirrorManifest(mirror)
            expect(global.fetch).toHaveBeenCalledTimes(2)
        })
    })

    describe('URL Fallbacks', () => {
        it('should correctly transform URLs for mirrors', async () => {
            const url = 'https://resources.download.minecraft.net/ab/abcdef'
            const filePath = '/tmp/test'
            
            mockFs.readFile.mockResolvedValue('{}')
            
            await processor.loadContentWithRemoteFallback(url, filePath, null)
            
            expect(mockDownloadFile).toHaveBeenCalledWith(expect.objectContaining({
                url: url,
                fallbackUrls: expect.arrayContaining(['http://mirror/assets/ab/abcdef'])
            }))
        })
    })
})
