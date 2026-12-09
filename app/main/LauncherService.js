const { ipcMain, app } = require('electron')
const path = require('path')
const ConfigManager = require('../assets/js/core/configmanager')
const ProcessBuilder = require('../assets/js/core/processbuilder')
const { MojangIndexProcessor } = require('../assets/js/core/dl/MojangIndexProcessor')
const { DistributionIndexProcessor } = require('../assets/js/core/dl/DistributionIndexProcessor')
const { LoggerUtil } = require('../assets/js/core/util/LoggerUtil')

const log = LoggerUtil.getLogger('LauncherService')

// Minimum free space required before we let the JVM start. Below this the
// modpack/asset writes fail with an opaque ENOSPC mid-launch, so we block
// the launch with an actionable message instead.
const MIN_FREE_DISK_GB = 1.0

class LauncherService {
    constructor() {
        this.activeProcess = null
        this.launching = false
    }

    init() {
        ipcMain.handle('launcher:launch', async (event, { serverId, authUser }) => {
            return await this.launch(event, serverId, authUser)
        })
        ipcMain.on('launcher:terminate', () => {
            if (this.activeProcess) {
                this.activeProcess._intentionalKill = true
                this.activeProcess.kill()
                this.activeProcess = null
            }
        })
    }

    async launch(event, serverId, authUser) {
        log.info(`Preparing launch for server: ${serverId}`)

        // Ignore duplicate launch requests fired while a launch is still in
        // progress (double click, impatient user on a slow machine). Killing
        // the booting instance here used to surface a bogus "code null" crash.
        if (this.launching) {
            log.warn('Launch already in progress. Ignoring duplicate launch request.')
            return { success: false, reason: 'launch-in-progress' }
        }

        if (this.activeProcess) {
            // A game instance is already running/booting. Never kill it here:
            // the Play button is re-clickable while the JVM is still loading
            // mods, and killing it produced an abrupt shutdown plus a bogus
            // "exit code null" crash overlay. Restarting the game is done via
            // the explicit terminate action (launcher:terminate).
            log.warn('A game process is already active. Ignoring duplicate launch request.')
            return { success: false, reason: 'game-already-running' }
        }

        this.launching = true

        try {
            return await this.launchInternal(event, serverId, authUser)
        } finally {
            // Always release the guard: an exception before pb.build() used to
            // leave `launching` stuck on true, blocking every later launch.
            this.launching = false
        }
    }

    /**
     * Free space (in GB) on the drive that holds the game data.
     * Resolves to Infinity when the value cannot be determined, so a broken
     * statfs never blocks launching.
     */
    async getFreeDiskSpaceGb() {
        try {
            const fs = require('fs/promises')
            const target = await ConfigManager.getCommonDirectory()
            const stats = await fs.statfs(target)
            return (stats.bavail * stats.bsize) / (1024 ** 3)
        } catch (err) {
            log.warn('Unable to determine free disk space:', err && err.message)
            return Infinity
        }
    }

    async launchInternal(event, serverId, authUser) {
        const freeGb = await this.getFreeDiskSpaceGb()
        if (freeGb < MIN_FREE_DISK_GB) {
            log.error(`Refusing to launch: only ${freeGb.toFixed(2)} GB free on disk.`)
            throw new Error(`INSUFFICIENT_DISK_SPACE: ${freeGb.toFixed(1)} GB free`)
        }

        const DistroManager = require('../assets/js/core/distromanager')
        const distro = await DistroManager.getDistribution()
        const serv = distro.getServerById(serverId)
        
        if (!serv) throw new Error('Server not found in distribution index.')

        const commonDir = await ConfigManager.getCommonDirectory()
        const mcVersion = serv.rawServer.minecraftVersion

        // 1. Initialize Processors
        const mojangProcessor = new MojangIndexProcessor(commonDir, mcVersion)
        const distroProcessor = new DistributionIndexProcessor(commonDir, distro, serverId)

        // 2. Load Manifests
        const modLoaderData = await distroProcessor.loadModLoaderVersionJson(serv)
        const versionData = await mojangProcessor.getVersionJson()

        // 3. Build Process
        const pb = new ProcessBuilder(serv, versionData, modLoaderData, authUser, app.getVersion())
        
        const { LogBatcher } = require('../assets/js/core/util/LogBatcher')
        
        log.info('Starting pb.build()...')
        try {
            this.activeProcess = await pb.build()
            log.info('pb.build() successful.')
            
            const logBatcher = new LogBatcher((combined) => {
                if (event && event.sender && !event.sender.isDestroyed()) {
                    event.sender.send('launcher:log', combined)
                }
            })

            // Inject Launch Context for the user to see in DevTools
            if (pb.args && pb.javaPath) {
                const sanitizedArgs = pb.args.map((arg, index, arr) => {
                    if (index > 0 && (arr[index - 1] === '--accessToken' || arr[index - 1] === '--uuid')) return '***'
                    return arg
                })
                const contextString = `====================================================\nLaunch Context:\nJava Path: ${pb.javaPath}\nArguments: ${sanitizedArgs.join(' ')}\n====================================================\n`
                logBatcher.enqueue(contextString)
            }
            
            if (this.activeProcess._hasClosed) {
                log.info(`Game process closed prematurely with code ${this.activeProcess._closeCode}`)
                if (event && event.sender && !event.sender.isDestroyed()) {
                    event.sender.send('launcher:exit', this.activeProcess._closeCode !== null ? this.activeProcess._closeCode : -1)
                }
                this.activeProcess = null
                return { success: true }
            }

            this.activeProcess.stdout.on('data', (data) => logBatcher.enqueue(data))
            this.activeProcess.stderr.on('data', (data) => {
                logBatcher.enqueue(data)
                if (event && event.sender && !event.sender.isDestroyed()) {
                    event.sender.send('launcher:log-error', data.toString())
                }
            })

            this.activeProcess.on('close', (code, signal) => {
                logBatcher.flush()
                logBatcher.destroy()
                log.info(`Game process closed with code ${code}`)
                if (event && event.sender && !event.sender.isDestroyed()) {
                    event.sender.send('launcher:exit', code !== null ? code : -1)
                }
                this.activeProcess = null
            })

            return { success: true }
        } catch (err) {
            log.error('Launch failed:', err)
            // Surface a disk-full failure during download/verify under the same
            // marker the UI understands instead of a raw ENOSPC stack.
            if (err && (err.code === 'ENOSPC' || /ENOSPC|no space left on device/i.test(err.message || ''))) {
                throw new Error('INSUFFICIENT_DISK_SPACE: write failed during launch')
            }
            throw err
        }
    }
}

module.exports = new LauncherService()
