const { DistributionAPI } = require('../common/DistributionAPI');
const { DistributionIndexProcessor } = require('./DistributionIndexProcessor');
const { MojangIndexProcessor } = require('./MojangIndexProcessor');
const { downloadQueue } = require('./DownloadEngine');
const { LoggerUtil } = require('../util/LoggerUtil');
const { validateLocalFile } = require('../common/FileUtils');
const path = require('path');

class FullRepair {
    static logger = LoggerUtil.getLogger('FullRepair');

    constructor(commonDirectory, instanceDirectory, launcherDirectory, serverId, devMode, trustedKeys) {
        this.commonDirectory = commonDirectory;
        this.instanceDirectory = instanceDirectory;
        this.launcherDirectory = launcherDirectory;
        this.serverId = serverId;
        this.devMode = devMode;
        this.trustedKeys = trustedKeys;
        this.processors = [];
        this.assets = [];
        this.distribution = null;
    }

    async spawnReceiver() {
        // No-op for compatibility, or throw warning
        FullRepair.logger.debug('spawnReceiver is deprecated and no-op in monolithic core.');
    }

    get childProcess() {
        // Mock child process for compatibility
        return {
            on: (event, cb) => {
                // We don't really emit events here in the same way,
                // but landing.js expects 'error' and 'close'.
                // Since we run in-process, errors are thrown and 'close' is end of execution.
                // We might not need this if we update landing.js
            }
        }
    }

    destroyReceiver() {
        // No-op
    }

    async verifyFiles(onProgress) {
        const api = new DistributionAPI(
            this.launcherDirectory,
            this.commonDirectory,
            this.instanceDirectory,
            null,
            this.devMode,
            this.trustedKeys
        );
        this.distribution = await api.getDistributionLocalLoadOnly();
        const server = this.distribution.getServerById(this.serverId);

        const mojangIndexProcessor = new MojangIndexProcessor(this.commonDirectory, server.rawServer.minecraftVersion);
        const distributionIndexProcessor = new DistributionIndexProcessor(this.commonDirectory, this.distribution, this.serverId);

        this.processors = [
            mojangIndexProcessor,
            distributionIndexProcessor
        ];

        let numStages = 0;
        for (const processor of this.processors) {
            await processor.init();
            numStages += processor.totalStages();
        }

        const assets = [];
        let completedStages = 0;

        for (const processor of this.processors) {
            const result = await processor.validate(async () => {
                completedStages++;
                const percent = Math.trunc((completedStages / numStages) * 100);
                if (onProgress) onProgress(percent);
            });

            Object.values(result)
                .flatMap(asset => asset)
                .forEach(asset => assets.push(asset));
        }

        // Multiple asset ids share the same content hash/path (e.g. duplicate entries in an
        // asset index). Downloading the same target twice races two writers on one file.
        const seen = new Set();
        const deduped = [];
        for (const asset of assets) {
            if (!asset) continue;
            const resolved = typeof asset.path === 'string' && asset.path.length > 0 ? path.resolve(asset.path) : null;
            const key = resolved
                ? (process.platform === 'win32' ? resolved.toLowerCase() : resolved)
                : `id:${asset.id}:${asset.hash}`;
            if (seen.has(key)) {
                FullRepair.logger.debug(`Skipping duplicate asset ${asset.id} (same target as an earlier asset)`);
                continue;
            }
            seen.add(key);
            deduped.push(asset);
        }

        this.assets = deduped;
        return this.assets.length;
    }

    async download(onProgress) {
        const expectedTotalSize = this.assets.reduce((acc, a) => acc + a.size, 0);

        let currentPercent = 0;
        const receivedEach = await downloadQueue(this.assets, received => {
            if (expectedTotalSize > 0) {
                const nextPercent = Math.min(100, Math.trunc((received / expectedTotalSize) * 100));
                if (currentPercent !== nextPercent) {
                    currentPercent = nextPercent;
                    if (onProgress) onProgress(currentPercent);
                }
            } else {
                if (onProgress) onProgress(100);
            }
        });

        for (const asset of this.assets) {
            if (asset.size !== receivedEach[asset.id]) {
                FullRepair.logger.warn(`Asset ${asset.id} declared a size of ${asset.size} bytes, but ${receivedEach[asset.id]} were received!`);
                if (!await validateLocalFile(asset.path, asset.algo, asset.hash, asset.size)) {
                    FullRepair.logger.error(`Hashes do not match, ${asset.id} may be corrupted.`);
                    
                    // Track corruption event
                    if (typeof window !== 'undefined' && typeof window.Analytics !== 'undefined') {
                        window.Analytics.capture('File Corruption Detected', {
                            asset_id: asset.id,
                            serverId: this.serverId
                        })
                    }
                }
            }
        }

        for (const processor of this.processors) {
            await processor.postDownload();
        }
    }
}

module.exports = { FullRepair }
