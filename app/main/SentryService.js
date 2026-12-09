const Sentry = require('@sentry/electron/main')

// Events matching these never reach Sentry (see beforeSend). Exposed here as
// well so callers can skip showing an event id that would not be searchable.
const FILTERED_MESSAGE_FRAGMENTS = [
    'is not signed by the application owner',
    'terminated in a root certificate which is not trusted',
    "error invoking remote method 'config:save'",
    'fs:statfs',
    '/proc/meminfo',
    'sodium-native.node',
    'ERR_CONNECTION_RESET',
    'ENOSPC',
    'EPERM',
    'EBUSY',
    'No distribution file found'
]
const FILTERED_ERROR_CODES = ['EPERM', 'EBUSY', 'ENOSPC']

/**
 * @param {string} message
 * @param {string} [code]
 * @returns {boolean} True when the event should be dropped locally.
 */
function isLocallyFiltered(message, code) {
    if (code && FILTERED_ERROR_CODES.includes(code)) return true
    if (typeof message !== 'string') return false
    return FILTERED_MESSAGE_FRAGMENTS.some((fragment) => message.includes(fragment))
}

class SentryService {
    constructor() {
        this.initialized = false
        this.envelopeTimestamps = []
    }

    init() {
        if (this.initialized) return
        this.initialized = true

        const { app } = require('electron')
        const isProd = app.isPackaged || process.env.NODE_ENV === 'production'

        if (app.isReady()) {
            console.warn('[SentryService] Sentry was initialized AFTER app ready. This is not recommended.')
        }

        try {
            let release = undefined
            try {
                const versionData = require('../assets/version.json')
                release = versionData.release
            } catch (e) {
                // Fallback if version.json is missing (e.g. dev without bundle)
            }

            Sentry.init({
                dsn: 'https://f02442d2a0733ac2c810b8d8d7f4a21e@o4508545424359424.ingest.de.sentry.io/4508545432027216',
                enabled: isProd,
                release: release,
                beforeSend(event, hint) {
                    const error = hint.originalException
                    const message = (error && error.message) || event.message || ''
                    const code = (error && error.code) || ''

                    if (isLocallyFiltered(message, code)) {
                        return null
                    }

                    // Sanitize huge error messages to prevent them from becoming massive titles
                    if (event.exception && event.exception.values && event.exception.values.length > 0) {
                        for (let ex of event.exception.values) {
                            if (ex.value && typeof ex.value === 'string') {
                                let cleanValue = ex.value
                                if (cleanValue.includes('Require stack:')) cleanValue = cleanValue.split('Require stack:')[0]
                                if (cleanValue.includes('--- Log Tail ---')) cleanValue = cleanValue.split('--- Log Tail ---')[0]
                                if (cleanValue.includes('\n')) cleanValue = cleanValue.split('\n')[0]
                                cleanValue = cleanValue.trim()
                                if (cleanValue.length > 150) cleanValue = cleanValue.substring(0, 150) + '...'
                                ex.value = cleanValue
                            }
                        }
                    }
                    if (event.message && typeof event.message === 'string') {
                        let cleanMessage = event.message
                        if (cleanMessage.includes('Require stack:')) cleanMessage = cleanMessage.split('Require stack:')[0]
                        if (cleanMessage.includes('--- Log Tail ---')) cleanMessage = cleanMessage.split('--- Log Tail ---')[0]
                        if (cleanMessage.includes('\n')) cleanMessage = cleanMessage.split('\n')[0]
                        cleanMessage = cleanMessage.trim()
                        if (cleanMessage.length > 150) cleanMessage = cleanMessage.substring(0, 150) + '...'
                        event.message = cleanMessage
                    }

                    // Duplicate Sentry events to FortenLog (Client DSN)
                    if (isProd) {
                        try {
                            const now = Date.now()
                            const oneHourAgo = now - 3600000
                            const instance = module.exports
                            
                            instance.envelopeTimestamps = (instance.envelopeTimestamps || []).filter(t => t > oneHourAgo)
                            if (instance.envelopeTimestamps.length >= 20) {
                                return event // Discard sending duplicate to FortenLog, but let local Sentry process it
                            }
                            instance.envelopeTimestamps.push(now)

                            const eventStr = JSON.stringify(event)
                            const envelopeHeader = JSON.stringify({
                                event_id: event.event_id,
                                sent_at: new Date().toISOString()
                            })
                            const itemHeader = JSON.stringify({
                                type: 'event',
                                length: Buffer.byteLength(eventStr, 'utf8')
                            })
                            const envelope = `${envelopeHeader}\n${itemHeader}\n${eventStr}`

                            fetch('https://fortenlog.nikita.best/api/flauncher/envelope/', {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/x-sentry-envelope',
                                    'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=fl_d11d7795cb144b569026b61f6f22bf1c'
                                },
                                body: envelope
                            }).catch(err => {
                                // Silent fail in prod
                            })
                        } catch (err) {
                            // Silent fail in prod
                        }
                    }

                    return event
                },
                beforeBreadcrumb(breadcrumb) {
                    if (breadcrumb.category === 'console' && breadcrumb.level === 'error') {
                        const message = breadcrumb.message || ''
                        if (message.includes('is not signed by the application owner')) {
                            return null
                        }
                    }
                    return breadcrumb
                }
            })
        } catch (e) {
            console.error('[SentryService] Failed to initialize Sentry:', e)
        }
    }

    /**
     * @returns {string|null} The Sentry event id, or null when nothing was sent.
     */
    captureMessage(message, level = 'info') {
        if (isLocallyFiltered(typeof message === 'string' ? message : '')) return null
        try {
            return Sentry.captureMessage(message, level) || null
        } catch (e) {
            return null
        }
    }

    /**
     * @returns {string|null} The Sentry event id, or null when nothing was sent.
     */
    captureException(error) {
        if (!error) return null

        try {
            const errorStr = typeof error === 'string' ? error : (error.message || error.toString())
            const code = typeof error === 'object' ? error.code : undefined
            if (isLocallyFiltered(errorStr, code)) return null

            if (typeof error === 'string') {
            let messagePart = error
            let logTailPart = ''
            
            if (error.includes('\n\n--- Log Tail ---\n')) {
                const parts = error.split('\n\n--- Log Tail ---\n')
                messagePart = parts[0]
                logTailPart = parts[1]
            }

            if (messagePart.includes('\n') && messagePart.includes('at ')) {
                const firstLine = messagePart.split('\n')[0]
                const msg = firstLine.replace(/^[a-zA-Z_$][a-zA-Z0-9_$]*Error:\s*/, '')
                const reconstructedError = new Error(msg)
                reconstructedError.stack = error
                
                const match = firstLine.match(/^([a-zA-Z_$][a-zA-Z0-9_$]*Error):/)
                if (match) {
                    reconstructedError.name = match[1]
                }
                
                return Sentry.captureException(reconstructedError) || null
            } else {
                const reconstructedError = new Error(messagePart)
                if (logTailPart) {
                    reconstructedError.stack = error
                }
                return Sentry.captureException(reconstructedError) || null
            }
            }
            return Sentry.captureException(error) || null
        } catch (e) {
            return null
        }
    }
}

module.exports = new SentryService()
