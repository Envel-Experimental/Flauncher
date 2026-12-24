const path = require('path')
const fs = require('fs')
const os = require('os')
const crypto = require('crypto')
const { ReadableStream } = require('stream/web')
const { downloadFile } = require('../../../../../../../app/assets/js/core/dl/DownloadEngine')
const MirrorManager = require('../../../../../../../network/MirrorManager')

function mockResponse(content) {
    return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': Buffer.byteLength(content).toString() }),
        body: new ReadableStream({
            start(controller) {
                if (content.length > 0) controller.enqueue(Buffer.from(content))
                controller.close()
            }
        })
    }
}

describe('DownloadEngine metadata JSON healing', () => {
    let tmpDir

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlengine-json-test-'))
        global.Request = class Request {
            constructor(url, options) {
                this.url = url
                this.headers = options?.headers || new Headers()
            }
        }
    })

    afterEach(() => {
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        } catch (e) { }
    })

    test('re-downloads corrupt cached metadata JSON instead of reusing it', async () => {
        const destPath = path.join(tmpDir, 'version_manifest_v2.json')
        fs.writeFileSync(destPath, '{"broken": ')

        const validContent = JSON.stringify({ latest: { release: '1.20.1' }, versions: [] })
        const expectedHash = crypto.createHash('sha1').update(validContent).digest('hex')
        const originalFetch = global.fetch
        global.fetch = jest.fn().mockResolvedValue(mockResponse(validContent))

        try {
            const asset = {
                id: 'version_manifest_v2.json',
                url: 'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json',
                path: destPath,
                algo: 'sha1',
                hash: expectedHash,
                size: Buffer.byteLength(validContent),
                expectJson: true,
                maxAttempts: 1
            }

            await downloadFile(asset, null, true)

            expect(global.fetch).toHaveBeenCalledTimes(1)
            expect(JSON.parse(fs.readFileSync(destPath, 'utf8'))).toEqual(JSON.parse(validContent))
        } finally {
            global.fetch = originalFetch
        }
    })

    test('rejects empty downloaded metadata JSON and cleans up temp file', async () => {
        const destPath = path.join(tmpDir, 'asset-index.json')
        const originalFetch = global.fetch
        global.fetch = jest.fn().mockResolvedValue(mockResponse(''))
        const reportFailureSpy = jest.spyOn(MirrorManager, 'reportFailure')

        try {
            const asset = {
                id: 'asset-index.json',
                url: 'https://launchermeta.mojang.com/mc/game/asset-index.json',
                path: destPath,
                algo: 'sha1',
                hash: null,
                size: 0,
                expectJson: true,
                maxAttempts: 1
            }

            await expect(downloadFile(asset, null, true)).rejects.toThrow(/Validation failed/)

            expect(fs.existsSync(destPath)).toBe(false)
            expect(fs.existsSync(destPath + '.tmp')).toBe(false)
        } finally {
            global.fetch = originalFetch
            reportFailureSpy.mockRestore()
        }
    })

    test('forced metadata JSON rejects empty response and falls back to a valid mirror', async () => {
        const destPath = path.join(tmpDir, 'version_manifest_v2.json')
        const validContent = JSON.stringify({ latest: { release: '1.20.1' }, versions: [] })
        const originalFetch = global.fetch
        const reportFailureSpy = jest.spyOn(MirrorManager, 'reportFailure')
        global.fetch = jest.fn()
            .mockResolvedValueOnce(mockResponse(''))
            .mockResolvedValueOnce(mockResponse(validContent))

        try {
            const asset = {
                id: 'version_manifest_v2.json',
                url: 'https://primary.example/version_manifest_v2.json',
                fallbackUrls: ['https://fallback.example/version_manifest_v2.json'],
                path: destPath,
                algo: null,
                hash: null,
                size: 0,
                expectJson: true,
                force: true,
                maxAttempts: 2
            }

            await downloadFile(asset, null, true)

            expect(global.fetch).toHaveBeenCalledTimes(2)
            expect(JSON.parse(fs.readFileSync(destPath, 'utf8'))).toEqual(JSON.parse(validContent))
        } finally {
            global.fetch = originalFetch
            reportFailureSpy.mockRestore()
        }
    })

    test('reuses valid cached metadata JSON without network request', async () => {
        const destPath = path.join(tmpDir, 'cached-index.json')
        const validContent = JSON.stringify({ objects: {} })
        fs.writeFileSync(destPath, validContent)

        const expectedHash = crypto.createHash('sha1').update(validContent).digest('hex')
        const originalFetch = global.fetch
        global.fetch = jest.fn()

        try {
            const asset = {
                id: 'cached-index.json',
                url: 'https://launchermeta.mojang.com/mc/game/cached-index.json',
                path: destPath,
                algo: 'sha1',
                hash: expectedHash,
                size: Buffer.byteLength(validContent),
                expectJson: true,
                maxAttempts: 1
            }

            const res = await downloadFile(asset, null, true)

            expect(res.source).toBe('local')
            expect(global.fetch).not.toHaveBeenCalled()
        } finally {
            global.fetch = originalFetch
        }
    })
})
