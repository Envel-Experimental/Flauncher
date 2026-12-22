/**
 * Offline accounts are keyed by a dashless MD5 uuid while Microsoft accounts use the
 * dashed Minecraft profile id. The same account could therefore be stored twice and
 * rendered as two identical rows in the account picker, so the database is collapsed
 * on load. These tests pin the merge rules and the resilience of the routine.
 */

const path = require('path')

describe('ConfigManager.dedupeAuthDatabase', () => {
    let ConfigManager

    beforeEach(() => {
        jest.resetModules()

        jest.doMock('fs/promises', () => ({
            mkdir: jest.fn().mockResolvedValue(),
            access: jest.fn().mockResolvedValue(),
            readFile: jest.fn(),
            writeFile: jest.fn()
        }))

        jest.doMock('os', () => ({
            totalmem: jest.fn().mockReturnValue(16 * 1024 * 1024 * 1024),
            platform: jest.fn().mockReturnValue('win32'),
            homedir: jest.fn().mockReturnValue('C:\\Users\\Mock'),
            arch: jest.fn().mockReturnValue('x64')
        }))

        jest.doMock('electron', () => ({
            app: {
                getPath: jest.fn().mockReturnValue('C:\\MockUserData'),
                getName: jest.fn().mockReturnValue('Flauncher')
            }
        }), { virtual: true })

        const pathutilPath = path.resolve(__dirname, '../../../../../../app/assets/js/core/pathutil')
        jest.doMock(pathutilPath, () => ({
            getLauncherDirectory: jest.fn().mockReturnValue('C:\\MockLauncher'),
            getDataDirectory: jest.fn().mockReturnValue('C:\\MockLauncher\\data')
        }), { virtual: true })

        const securityPath = path.resolve(__dirname, '../../../../../../app/assets/js/core/util/SecurityUtils')
        jest.doMock(securityPath, () => ({
            encryptString: jest.fn((s) => 'encrypted_' + s),
            decryptString: jest.fn((s) => String(s).replace('encrypted_', ''))
        }), { virtual: true })

        ConfigManager = require('../../../../../../app/assets/js/core/configmanager')
    })

    const dashed = '12345678-90ab-cdef-1234-567890abcdef'
    const dashless = '1234567890abcdef1234567890abcdef'

    test('collapses entries for the same account stored under both key formats', () => {
        const database = {
            [dashed]: { uuid: dashed, type: 'microsoft', username: 'Steve' },
            [dashless]: { uuid: dashless, type: 'mojang', username: 'Steve' }
        }

        const result = ConfigManager.dedupeAuthDatabase(database, dashed)

        expect(Object.keys(result.database)).toEqual([dashed])
        expect(result.selectedAccount).toBe(dashed)
    })

    test('keeps distinct accounts untouched', () => {
        const other = 'aaaabbbbccccddddeeeeffff00001111'
        const database = {
            [dashed]: { uuid: dashed, username: 'Steve' },
            [other]: { uuid: other, username: 'Alex' }
        }

        const result = ConfigManager.dedupeAuthDatabase(database, dashed)

        expect(Object.keys(result.database).sort()).toEqual([dashed, other].sort())
        expect(result.selectedAccount).toBe(dashed)
    })

    test('prefers the selected entry when the duplicate pair is collapsed', () => {
        const database = {
            [dashless]: { uuid: dashless, type: 'mojang' },
            [dashed]: { uuid: dashed, type: 'microsoft' }
        }

        const result = ConfigManager.dedupeAuthDatabase(database, dashed)

        expect(result.database[dashed]).toBeDefined()
        expect(result.database[dashless]).toBeUndefined()
        expect(result.selectedAccount).toBe(dashed)
    })

    test('falls back to the first surviving account when the selection was dropped', () => {
        const database = {
            [dashed]: { uuid: dashed, username: 'Steve' },
            [dashless]: { uuid: dashless, username: 'Steve' }
        }

        const result = ConfigManager.dedupeAuthDatabase(database, dashless)

        expect(result.database[dashless]).toBeDefined()
        expect(result.selectedAccount).toBe(dashless)
    })

    test('repairs a selection that points at an unknown account', () => {
        const database = { [dashed]: { uuid: dashed } }

        const result = ConfigManager.dedupeAuthDatabase(database, 'ffffffffffffffffffffffffffffffff')

        expect(result.selectedAccount).toBe(dashed)
    })

    test('keeps keys that are not uuid shaped', () => {
        const database = {
            legacy: { username: 'Legacy' },
            [dashed]: { uuid: dashed }
        }

        const result = ConfigManager.dedupeAuthDatabase(database, dashed)

        expect(result.database.legacy).toEqual({ username: 'Legacy' })
        expect(result.database[dashed]).toBeDefined()
    })

    test('drops malformed entries without throwing', () => {
        const database = {
            [dashed]: null,
            [dashless]: 'not-an-object',
            [dashed.toUpperCase()]: { uuid: dashed.toUpperCase() }
        }

        const result = ConfigManager.dedupeAuthDatabase(database, null)

        expect(Object.keys(result.database)).toHaveLength(1)
        expect(result.selectedAccount).toBe(Object.keys(result.database)[0])
    })

    test('handles empty and invalid databases', () => {
        expect(ConfigManager.dedupeAuthDatabase({}, 'abc')).toEqual({
            database: {},
            selectedAccount: null
        })
        expect(ConfigManager.dedupeAuthDatabase(null, 'abc').database).toEqual({})
        expect(ConfigManager.dedupeAuthDatabase([], null).database).toEqual({})
        expect(ConfigManager.dedupeAuthDatabase('nope', null).database).toEqual({})
    })
})
