// Mock electron (AutoUpdaterService requires ipcMain/app from 'electron')
const mockExistsSync = jest.fn()
const mockReadFileSync = jest.fn()
jest.mock('electron', () => ({
    ipcMain: {
        on: jest.fn()
    },
    app: {
        getVersion: jest.fn().mockReturnValue('3.2.3'),
        getAppPath: jest.fn().mockReturnValue('/app.asar'),
        isPackaged: true
    }
}))

// Mock fs so getLocalBuildHash can be driven per test
jest.mock('fs', () => ({
    existsSync: (...args) => mockExistsSync(...args),
    readFileSync: (...args) => mockReadFileSync(...args)
}))

jest.mock('../../../../app/assets/js/core/util/SignatureUtils', () => ({
    verifyDistribution: jest.fn().mockResolvedValue(true)
}))

// Mock ConfigManager: fetchWithTimeout returns a GitHub releases payload
const mockFetch = jest.fn()
jest.mock('../../../../app/assets/js/core/configmanager', () => ({
    fetchWithTimeout: (...args) => mockFetch(...args),
    getDataDirectory: jest.fn().mockReturnValue('/data')
}))

// Mock electron-updater (instance methods so isUpdateAvailable can be patched)
const mockCheckForUpdates = jest.fn()
const mockAutoUpdater = {
    checkForUpdates: mockCheckForUpdates,
    setFeedURL: jest.fn(),
    on: jest.fn(),
    removeAllListeners: jest.fn(),
    allowPrerelease: false,
    quitAndInstall: jest.fn(),
    isUpdateAvailable: jest.fn().mockResolvedValue(false)
}
jest.mock('electron-updater', () => ({
    autoUpdater: mockAutoUpdater
}))

const AutoUpdaterService = require('../../../../app/main/AutoUpdaterService')

const LOCAL_HASH = 'localabc123'
const REMOTE_FULL_SHA = 'fedcba9876543210fedcba9876543210fedcba98'

/**
 * Mirrors the real GitHub API shape: newest release first, `target_commitish`
 * holds the branch name ("master") and the commit lives in the release body.
 */
const releasesPayload = (options = {}) => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve([
        {
            id: 3,
            draft: false,
            prerelease: true,
            name: 'Prerelease build from master',
            tag_name: 'prerelease-48681131990',
            target_commitish: options.targetCommitish || 'master',
            body: options.body !== undefined
                ? options.body
                : '**Branch**:  master\n**Commit**:  ' + (options.commit || REMOTE_FULL_SHA) + '\n\nBuilt automatically by workflow run 48681131990.'
        },
        {
            id: 2,
            draft: false,
            prerelease: false,
            name: 'Release build',
            tag_name: 'release-47932887715',
            target_commitish: 'master',
            body: '**Branch**:  master\n**Commit**:  0123456789abcdef0123456789abcdef01234567\n'
        }
    ])
})

describe('AutoUpdaterService: Floating Release hash gate', () => {
    let mockSender

    beforeEach(() => {
        jest.clearAllMocks()
        mockSender = {
            send: jest.fn(),
            isDestroyed: jest.fn().mockReturnValue(false)
        }
        AutoUpdaterService._originalIsUpdateAvailable = null
        AutoUpdaterService._floatingOverride = null
        AutoUpdaterService._floatingGatePatched = false

        // Packed layout only: app.asar/app/assets/version.json exists.
        mockExistsSync.mockImplementation((p) => /[\\/]app[\\/]assets[\\/]version\.json$/.test(String(p)))
        mockReadFileSync.mockImplementation(() => JSON.stringify({ version: '3.2.3', buildHash: LOCAL_HASH }))

        mockFetch.mockResolvedValue(releasesPayload())
        mockAutoUpdater.isUpdateAvailable = jest.fn().mockResolvedValue(false)
        mockCheckForUpdates.mockResolvedValue({
            updateInfo: { version: '3.2.3', releaseName: 'Prerelease build from master', prerelease: true }
        })
    })

    test('reads the local build hash from the packed asar layout', () => {
        expect(AutoUpdaterService.getLocalBuildHash()).toBe(LOCAL_HASH)
        const probes = mockExistsSync.mock.calls.map((c) => String(c[0]).replace(/\\/g, '/'))
        expect(probes).toContain('/app.asar/app/assets/version.json')
    })

    test('parses the commit from the release body, not from the branch name', () => {
        expect(AutoUpdaterService.extractReleaseCommit({
            target_commitish: 'master',
            body: '**Commit**:  ' + REMOTE_FULL_SHA
        })).toBe(REMOTE_FULL_SHA.slice(0, 7))
    })

    test('ignores a branch name in target_commitish', () => {
        expect(AutoUpdaterService.extractReleaseCommit({ target_commitish: 'master' })).toBe('')
    })

    test('forces an equal-version update when floating commit differs from the local build', async () => {
        await AutoUpdaterService.handleAction({ sender: mockSender }, 'checkForUpdate', true)

        const patched = mockAutoUpdater.isUpdateAvailable
        expect(await patched({ version: '3.2.3' })).toBe(true)
        expect(mockCheckForUpdates).toHaveBeenCalled()
    })

    test('does not force an update when the remote commit matches the local build', async () => {
        mockFetch.mockResolvedValue(releasesPayload({ commit: LOCAL_HASH + '0000000' }))

        const original = mockAutoUpdater.isUpdateAvailable
        await AutoUpdaterService.handleAction({ sender: mockSender }, 'checkForUpdate', true)

        expect(mockAutoUpdater.isUpdateAvailable).toBe(original)
    })

    test('does not force an update when the commit cannot be determined', async () => {
        // Body without a commit line and a branch name in target_commitish.
        mockFetch.mockResolvedValue(releasesPayload({ body: 'Built automatically by workflow run 1.', targetCommitish: 'master' }))

        const original = mockAutoUpdater.isUpdateAvailable
        await AutoUpdaterService.handleAction({ sender: mockSender }, 'checkForUpdate', true)

        expect(mockAutoUpdater.isUpdateAvailable).toBe(original)
        expect(await mockAutoUpdater.isUpdateAvailable({ version: '3.2.3' })).toBe(false)
    })

    test('does not patch the gate when floating mode is disabled', async () => {
        const original = mockAutoUpdater.isUpdateAvailable
        await AutoUpdaterService.handleAction({ sender: mockSender }, 'checkForUpdate', false)
        expect(mockAutoUpdater.isUpdateAvailable).toBe(original)
    })

    test('restores the original gate after floating mode is disabled', async () => {
        const original = mockAutoUpdater.isUpdateAvailable

        await AutoUpdaterService.handleAction({ sender: mockSender }, 'checkForUpdate', true)
        const patched = mockAutoUpdater.isUpdateAvailable
        expect(patched).not.toBe(original)
        expect(await patched({ version: '3.2.3' })).toBe(true)

        await AutoUpdaterService.handleAction({ sender: mockSender }, 'checkForUpdate', false)
        expect(mockAutoUpdater.isUpdateAvailable).toBe(original)
    })

    test('keeps native behaviour when the GitHub API fails', async () => {
        mockFetch.mockResolvedValue({ ok: false, status: 403 })
        const original = mockAutoUpdater.isUpdateAvailable

        await AutoUpdaterService.handleAction({ sender: mockSender }, 'checkForUpdate', true)

        expect(mockCheckForUpdates).toHaveBeenCalled()
        expect(mockAutoUpdater.isUpdateAvailable).toBe(original)
    })

    test('falls back to BUILD_HASH when version.json is missing', () => {
        mockExistsSync.mockReturnValue(false)
        process.env.BUILD_HASH = 'envsha999'
        try {
            expect(AutoUpdaterService.getLocalBuildHash()).toBe('envsha999')
        } finally {
            delete process.env.BUILD_HASH
        }
    })

    test('returns "unknown" when no build metadata is available at all', () => {
        mockExistsSync.mockReturnValue(false)
        expect(AutoUpdaterService.getLocalBuildHash()).toBe('unknown')
    })
})
