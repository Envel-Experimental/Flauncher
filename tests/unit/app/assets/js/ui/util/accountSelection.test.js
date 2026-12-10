/**
 * @jest-environment jsdom
 *
 * Selecting an account in Settings used to change only ConfigManager. The
 * landing profile widget (top-right avatar) kept rendering the old account
 * until the launcher was restarted, because nothing repainted it.
 */

const { bindAccountSelector } = require('@ui/util/accountSelection.js')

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
