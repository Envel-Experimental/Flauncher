const path = require('path')
const os = require('os')
const fs = require('fs/promises')

jest.mock('../../../../../../../app/assets/js/core/common/FileUtils', () => ({
    extractZip: jest.fn()
}))

jest.mock('../../../../../../../app/assets/js/core/common/MojangUtils', () => ({
    getMojangOS: jest.fn(() => 'windows'),
    isLibraryCompatible: jest.fn(() => true),
    mcVersionAtLeast: jest.fn(() => true)
}))

jest.mock('../../../../../../../app/assets/js/core/util/LoggerUtil', () => ({
    LoggerUtil: {
        getLogger: jest.fn(() => ({
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn()
        }))
    }
}))

jest.mock('../../../../../../../app/assets/js/core/configmanager', () => ({}))

const LaunchArgumentBuilder = require('../../../../../../../app/assets/js/core/game/LaunchArgumentBuilder')
const { extractZip } = require('../../../../../../../app/assets/js/core/common/FileUtils')

const nativeManifest = {
    libraries: [
        {
            name: 'org.lwjgl:lwjgl:3.3.1',
            natives: { windows: 'natives-windows' },
            downloads: {
                classifiers: {
                    'natives-windows': { path: 'org/lwjgl/lwjgl/3.3.1/lwjgl-3.3.1-natives-windows.jar' }
                }
            }
        },
        {
            name: 'org.lwjgl:lwjgl-jemalloc:3.3.1',
            natives: { windows: 'natives-windows' },
            downloads: {
                classifiers: {
                    'natives-windows': { path: 'org/lwjgl/lwjgl-jemalloc/3.3.1/lwjgl-jemalloc-3.3.1-natives-windows.jar' }
                }
            }
        }
    ]
}

function createBuilder(vanillaManifest = nativeManifest) {
    return new LaunchArgumentBuilder(
        { rawServer: { id: 'test', minecraftVersion: '1.20.1' }, modules: [] },
        { id: '1.20.1', libraries: vanillaManifest.libraries },
        { arguments: { jvm: [], game: [] } },
        { displayName: 'Player' },
        '1.0.0',
        '/game',
        '/common'
    )
}

describe('LaunchArgumentBuilder native extraction isolation', () => {
    const tempDirs = []

    beforeAll(async () => {
        await fs.mkdir(os.tmpdir(), { recursive: true })
    })

    beforeEach(() => {
        extractZip.mockReset()
    })

    afterEach(async () => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
        }
    })

    async function makeTempNativePath() {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flauncher-native-'))
        tempDirs.push(dir)
        return dir
    }

    it('extracts each native archive into its own directory and cleans up isolated dirs', async () => {
        const tempNativePath = await makeTempNativePath()
        const seenDestinations = []

        extractZip.mockImplementation(async (archivePath, dest) => {
            seenDestinations.push(dest)
            await fs.mkdir(dest, { recursive: true })
            const fileName = archivePath.includes('jemalloc') ? 'jemalloc.dll' : 'lwjgl.dll'
            await fs.writeFile(path.join(dest, fileName), 'native')
        })

        await createBuilder()._resolveMojangLibraries(tempNativePath)

        expect(extractZip).toHaveBeenCalledTimes(2)
        expect(new Set(seenDestinations).size).toBe(2)
        for (const dest of seenDestinations) {
            expect(dest).not.toBe(tempNativePath)
        }

        await fs.access(path.join(tempNativePath, 'lwjgl.dll'))
        await fs.access(path.join(tempNativePath, 'jemalloc.dll'))
        await fs.access(path.join(tempNativePath, 'java', 'lwjgl.dll'))
        await fs.access(path.join(tempNativePath, 'lwjgl', 'lwjgl.dll'))

        const entries = await fs.readdir(tempNativePath)
        expect(entries.some(name => name.startsWith('.native_extract_'))).toBe(false)
    })

    it('retries a failed native extraction sequentially and produces the native files', async () => {
        const tempNativePath = await makeTempNativePath()
        let lwjglAttempts = 0

        extractZip.mockImplementation(async (archivePath, dest) => {
            if (archivePath.includes('lwjgl-3.3.1-natives-windows.jar')) {
                lwjglAttempts++
                if (lwjglAttempts === 1) {
                    throw new Error('simulated concurrent extraction collision')
                }
            }
            await fs.mkdir(dest, { recursive: true })
            const fileName = archivePath.includes('jemalloc') ? 'jemalloc.dll' : 'lwjgl.dll'
            await fs.writeFile(path.join(dest, fileName), 'native')
        })

        await createBuilder()._resolveMojangLibraries(tempNativePath)

        expect(lwjglAttempts).toBe(2)
        await fs.access(path.join(tempNativePath, 'lwjgl.dll'))
        await fs.access(path.join(tempNativePath, 'jemalloc.dll'))

        const entries = await fs.readdir(tempNativePath)
        expect(entries.some(name => name.startsWith('.native_extract_'))).toBe(false)
    })
})
