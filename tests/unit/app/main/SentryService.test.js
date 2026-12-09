const Sentry = require('@sentry/electron/main')

jest.mock('@sentry/electron/main')
jest.mock('electron', () => ({
    app: {
        isPackaged: false,
        isReady: jest.fn().mockReturnValue(false),
        getAppPath: jest.fn().mockReturnValue('/mock/app/path')
    }
}))

// Require service AFTER mock
const SentryService = require('../../../../app/main/SentryService')
const { app } = require('electron')

describe('SentryService', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        SentryService.initialized = false
    })

    test('should initialize with correct DSN', () => {
        app.isPackaged = true
        SentryService.init()
        
        expect(Sentry.init).toHaveBeenCalledWith(expect.objectContaining({
            dsn: 'https://f02442d2a0733ac2c810b8d8d7f4a21e@o4508545424359424.ingest.de.sentry.io/4508545432027216',
            enabled: true
        }))
    })

    test('should be disabled when not in production', () => {
        app.isPackaged = false
        process.env.NODE_ENV = 'development'
        SentryService.init()
        
        expect(Sentry.init).toHaveBeenCalledWith(expect.objectContaining({
            enabled: false
        }))
    })

    test('should filter out EPERM errors', () => {
        SentryService.init()
        const { beforeSend } = Sentry.init.mock.calls[0][0]
        
        const event = { event_id: '123' }
        const hint = { originalException: { code: 'EPERM' } }
        
        const result = beforeSend(event, hint)
        expect(result).toBeNull()
    })

    test('should filter out EBUSY errors', () => {
        SentryService.init()
        const { beforeSend } = Sentry.init.mock.calls[0][0]
        
        const event = { event_id: '123' }
        const hint = { originalException: { code: 'EBUSY' } }
        
        const result = beforeSend(event, hint)
        expect(result).toBeNull()
    })

    test('should NOT filter out generic errors', () => {
        SentryService.init()
        const { beforeSend } = Sentry.init.mock.calls[0][0]
        
        const event = { event_id: '123' }
        const hint = { originalException: new Error('Critical failure') }
        
        const result = beforeSend(event, hint)
        expect(result).toBe(event)
    })

    test('captureException should call Sentry.captureException', () => {
        const error = new Error('Test error')
        SentryService.captureException(error)
        expect(Sentry.captureException).toHaveBeenCalledWith(error)
    })

    test('captureException should reconstruct stack trace and call Sentry with Error object', () => {
        const stringStack = 'ReferenceError: x is not defined\n    at init (renderer-entry.js:14:5)'
        SentryService.captureException(stringStack)
        
        expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error))
        const capturedError = Sentry.captureException.mock.calls[0][0]
        expect(capturedError.name).toBe('ReferenceError')
        expect(capturedError.message).toBe('x is not defined')
        expect(capturedError.stack).toBe(stringStack)
    })

    test('captureException should wrap plain message strings in an Error object', () => {
        const msg = 'Something went wrong'
        SentryService.captureException(msg)

        expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error))
        const capturedError = Sentry.captureException.mock.calls[0][0]
        expect(capturedError.message).toBe(msg)
    })

    test('captureException should return the Sentry event id', () => {
        Sentry.captureException.mockReturnValue('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')
        const id = SentryService.captureException(new Error('boom'))
        expect(id).toBe('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')
    })

    test('captureException should return null for locally filtered errors', () => {
        const id = SentryService.captureException('EPERM: operation not permitted, unlink /x')
        expect(id).toBeNull()
        expect(Sentry.captureException).not.toHaveBeenCalled()
    })

    test('captureException should never throw and return null when Sentry fails', () => {
        Sentry.captureException.mockImplementation(() => { throw new Error('transport down') })
        expect(() => SentryService.captureException(new Error('boom'))).not.toThrow()
        expect(SentryService.captureException(new Error('boom'))).toBeNull()
    })

    test('captureMessage should return the event id or null', () => {
        Sentry.captureMessage.mockReturnValue('deadbeefdeadbeefdeadbeefdeadbeef')
        expect(SentryService.captureMessage('Game Crash: x')).toBe('deadbeefdeadbeefdeadbeefdeadbeef')

        Sentry.captureMessage.mockReturnValue(undefined)
        expect(SentryService.captureMessage('y')).toBeNull()
    })

    test('captureMessage should return null for locally filtered messages', () => {
        const id = SentryService.captureMessage('ENOSPC: no space left on device, open /x')
        expect(id).toBeNull()
        expect(Sentry.captureMessage).not.toHaveBeenCalled()
    })
})
