/**
 * @jest-environment jsdom
 *
 * Selecting an account in Settings used to change only ConfigManager. The
 * landing profile widget (top-right avatar) kept rendering the old account
 * until the launcher was restarted, because nothing repainted it.
 */

const { applySelectedAccount, bindAccountSelector } = require('@ui/util/accountSelection.js')

function renderAccounts() {
    document.body.innerHTML = `
        <div class="settingsAuthAccount" uuid="acc-1">
            <button class="settingsAuthAccountSelect" selected="">Выбран</button>
        </div>
        <div class="settingsAuthAccount" uuid="acc-2">
            <button class="settingsAuthAccountSelect">Выбрать аккаунт</button>
        </div>
    `
}

function bind(onSelect) {
    return bindAccountSelector(document.getElementsByClassName('settingsAuthAccountSelect'), {
        getUuid: (button) => button.closest('.settingsAuthAccount').getAttribute('uuid'),
        selectedLabel: 'Выбран',
        unselectedLabel: 'Выбрать аккаунт',
        onSelect
    })
}

describe('bindAccountSelector', () => {
    beforeEach(renderAccounts)

    test('selecting another account reports its uuid immediately', async () => {
        const onSelect = jest.fn(() => Promise.resolve())
        bind(onSelect)

        const buttons = document.getElementsByClassName('settingsAuthAccountSelect')
        await buttons[1].onclick({})

        expect(onSelect).toHaveBeenCalledTimes(1)
        expect(onSelect).toHaveBeenCalledWith('acc-2')
    })

    test('moves the selected marker and swaps labels', async () => {
        const onSelect = jest.fn(() => Promise.resolve())
        bind(onSelect)

        const buttons = document.getElementsByClassName('settingsAuthAccountSelect')
        await buttons[1].onclick({})

        expect(buttons[0].hasAttribute('selected')).toBe(false)
        expect(buttons[0].innerHTML).toBe('Выбрать аккаунт')
        expect(buttons[1].hasAttribute('selected')).toBe(true)
        expect(buttons[1].innerHTML).toBe('Выбран')
    })

    test('clicking the already selected account is a no-op', async () => {
        const onSelect = jest.fn(() => Promise.resolve())
        bind(onSelect)

        const buttons = document.getElementsByClassName('settingsAuthAccountSelect')
        await buttons[0].onclick({})

        expect(onSelect).not.toHaveBeenCalled()
        expect(buttons[0].hasAttribute('selected')).toBe(true)
    })

    test('survives an empty button list', () => {
        expect(bindAccountSelector(null, {})).toEqual([])
        expect(bindAccountSelector([], {})).toEqual([])
    })

    test('propagates selection failures to the caller', async () => {
        const onSelect = jest.fn(() => Promise.reject(new Error('boom')))
        bind(onSelect)

        const buttons = document.getElementsByClassName('settingsAuthAccountSelect')
        await expect(buttons[1].onclick({})).rejects.toThrow('boom')
    })
})

describe('applySelectedAccount', () => {
    const account = { uuid: 'acc-2', displayName: 'Second' }

    function makeConfigManager(overrides = {}) {
        return {
            setSelectedAccount: jest.fn(() => account),
            save: jest.fn(() => Promise.resolve()),
            ...overrides
        }
    }

    // Regression: the landing profile widget (top-right avatar and name) used
    // to keep the previous account until the launcher restarted.
    test('repaints the profile with the newly selected account', async () => {
        const configManager = makeConfigManager()
        const updateSelectedAccount = jest.fn()

        const selected = await applySelectedAccount('acc-2', { configManager, updateSelectedAccount })

        expect(selected).toBe(account)
        expect(configManager.setSelectedAccount).toHaveBeenCalledWith('acc-2')
        expect(configManager.save).toHaveBeenCalledTimes(1)
        expect(updateSelectedAccount).toHaveBeenCalledWith(account)
    })

    test('repaints before background validation runs', async () => {
        const calls = []
        const configManager = makeConfigManager()

        await applySelectedAccount('acc-2', {
            configManager,
            updateSelectedAccount: () => calls.push('repaint'),
            validateSelectedAccount: () => calls.push('validate')
        })

        expect(calls).toEqual(['repaint', 'validate'])
    })

    test('does not repaint when the account does not exist', async () => {
        const configManager = makeConfigManager({ setSelectedAccount: jest.fn(() => null) })
        const updateSelectedAccount = jest.fn()

        const selected = await applySelectedAccount('missing', { configManager, updateSelectedAccount })

        expect(selected).toBeNull()
        expect(configManager.save).not.toHaveBeenCalled()
        expect(updateSelectedAccount).not.toHaveBeenCalled()
    })

    test.each([
        ['null config manager', null, 'acc-2'],
        ['empty uuid', {}, ''],
        ['non-string uuid', {}, 42],
        ['undefined uuid', {}, undefined]
    ])('ignores invalid input: %s', async (_name, configManager, uuid) => {
        const updateSelectedAccount = jest.fn()

        const selected = await applySelectedAccount(uuid, {
            configManager: configManager === null ? null : makeConfigManager(),
            updateSelectedAccount
        })

        expect(selected).toBeNull()
        expect(updateSelectedAccount).not.toHaveBeenCalled()
    })

    // A failed write must not leave the UI showing the previous account.
    test('still repaints when persist fails, and logs the failure', async () => {
        const logError = jest.fn()
        const error = new Error('disk full')
        const configManager = makeConfigManager({ save: jest.fn(() => Promise.reject(error)) })
        const updateSelectedAccount = jest.fn()

        const selected = await applySelectedAccount('acc-2', {
            configManager,
            updateSelectedAccount,
            logError
        })

        expect(selected).toBe(account)
        expect(updateSelectedAccount).toHaveBeenCalledWith(account)
        expect(logError).toHaveBeenCalledWith(expect.stringContaining('persist'), error)
    })

    test('does not persist or repaint when storing the selection throws', async () => {
        const logError = jest.fn()
        const error = new Error('config is null')
        const configManager = makeConfigManager({
            setSelectedAccount: jest.fn(() => {
                throw error
            })
        })
        const updateSelectedAccount = jest.fn()

        const selected = await applySelectedAccount('acc-2', {
            configManager,
            updateSelectedAccount,
            logError
        })

        expect(selected).toBeNull()
        expect(configManager.save).not.toHaveBeenCalled()
        expect(updateSelectedAccount).not.toHaveBeenCalled()
        expect(logError).toHaveBeenCalledWith(expect.stringContaining('store'), error)
    })

    test('repaint errors do not break the switch', async () => {
        const logError = jest.fn()
        const error = new Error('no avatar container')
        const configManager = makeConfigManager()

        const selected = await applySelectedAccount('acc-2', {
            configManager,
            updateSelectedAccount: () => {
                throw error
            },
            logError
        })

        expect(selected).toBe(account)
        expect(logError).toHaveBeenCalledWith(expect.stringContaining('UI'), error)
    })

    test('background validation failures are swallowed', async () => {
        const logError = jest.fn()
        const error = new Error('invalid token')
        const configManager = makeConfigManager()

        await expect(
            applySelectedAccount('acc-2', {
                configManager,
                updateSelectedAccount: jest.fn(),
                validateSelectedAccount: () => Promise.reject(error),
                logError
            })
        ).resolves.toBe(account)

        await new Promise((resolve) => setImmediate(resolve))
        expect(logError).toHaveBeenCalledWith(expect.stringContaining('validate'), error)
    })

    test('works without optional UI hooks', async () => {
        const configManager = makeConfigManager()

        await expect(applySelectedAccount('acc-2', { configManager })).resolves.toBe(account)
    })
})
