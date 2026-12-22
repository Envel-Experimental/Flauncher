/**
 * @jest-environment jsdom
 *
 * Regression tests for the modal that refused to close after signing in.
 *
 * Reported symptom: a Microsoft account needed re-authorisation, the launcher fell
 * back to the nickname screen, and entering a nickname left the modal on screen.
 * The only escape was closing the whole application.
 */

import React from 'react'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import LoginScreen from '@app/assets/js/ui/react/components/LoginScreen'

const VIEWS = {
    landing: '#landing',
    login: '#loginContainer',
    settings: '#settingsContainer'
}

function buildDom() {
    document.body.innerHTML = `
        <div id="landing"></div>
        <div id="settingsContainer"></div>
        <div id="loginContainer" style="display: flex;"></div>
        <div id="video-controls-overlay"></div>
    `
}

function setupWindow({ current = VIEWS.landing, success, cancel, accounts = 1 } = {}) {
    const switchView = jest.fn()
    const getCurrentView = jest.fn(() => current)

    window.VIEWS = VIEWS
    window.switchView = switchView
    window.getCurrentView = getCurrentView
    window.loginViewOnSuccess = success
    window.loginViewOnCancel = cancel
    window.loginReauthHint = null
    window.loginCancelAllowed = true
    window.loginViewCancelHandler = null
    window.Lang = { queryEJS: () => '' }

    window.ConfigManager = {
        getAuthAccounts: () => Object.fromEntries(
            Array.from({ length: accounts }, (_, i) => [`uuid-${i}`, { uuid: `uuid-${i}` }])
        ),
        getSelectedServer: () => null,
        getSelectedAccount: jest.fn(() => ({ uuid: 'uuid-0' })),
        setSelectedAccount: jest.fn(),
        setSelectedServer: jest.fn(),
        save: jest.fn(() => Promise.resolve())
    }

    window.AuthManager = {
        addMojangAccount: jest.fn(() => Promise.resolve({ uuid: 'uuid-offline' }))
    }

    window.DistroAPI = {
        // Never settles: the server list is irrelevant here and a late state update
        // would only add React act() noise to the assertions.
        getDistribution: () => new Promise(() => {})
    }

    return { switchView, getCurrentView }
}

function loginContainer() {
    return document.getElementById('loginContainer')
}

async function typeNickname(value) {
    fireEvent.change(screen.getByPlaceholderText('Никнейм'), { target: { value } })
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить' }))
}

describe('LoginScreen cannot trap the user', () => {
    let originalWindowProps

    beforeAll(() => {
        originalWindowProps = {
            VIEWS: window.VIEWS,
            switchView: window.switchView,
            getCurrentView: window.getCurrentView,
            ConfigManager: window.ConfigManager,
            AuthManager: window.AuthManager,
            DistroAPI: window.DistroAPI,
            Lang: window.Lang
        }
    })

    afterAll(() => {
        cleanup()
        Object.assign(window, originalWindowProps)
    })

    beforeEach(() => {
        buildDom()
    })

    afterEach(() => {
        cleanup()
        jest.clearAllMocks()
    })

    test('renders the nickname form into the login overlay', () => {
        setupWindow()
        render(<LoginScreen />)

        expect(screen.getByPlaceholderText('Никнейм')).toBeTruthy()
        expect(loginContainer().contains(screen.getByPlaceholderText('Никнейм'))).toBe(true)
    })

    test('the back button hides the overlay and switches to the cancel target', () => {
        const { switchView } = setupWindow({
            current: VIEWS.login,
            cancel: VIEWS.settings
        })
        render(<LoginScreen />)

        fireEvent.click(screen.getByTitle('Отмена'))

        expect(loginContainer().style.display).toBe('none')
        expect(switchView).toHaveBeenCalledWith(VIEWS.login, VIEWS.settings)
    })

    test('Escape closes the overlay just like the back button', () => {
        const { switchView } = setupWindow({
            current: VIEWS.login,
            cancel: VIEWS.settings
        })
        render(<LoginScreen />)

        fireEvent.keyDown(document, { key: 'Escape' })

        expect(loginContainer().style.display).toBe('none')
        expect(switchView).toHaveBeenCalledWith(VIEWS.login, VIEWS.settings)
    })

    test('a self-referential cancel target falls back to Settings instead of doing nothing', () => {
        // The first-run flow used to store the login view itself here.
        const { switchView } = setupWindow({
            current: VIEWS.login,
            cancel: VIEWS.login
        })
        render(<LoginScreen />)

        fireEvent.click(screen.getByTitle('Отмена'))

        expect(loginContainer().style.display).toBe('none')
        expect(switchView).toHaveBeenCalledWith(VIEWS.login, VIEWS.settings)
    })

    test('an empty current view still resolves a way out', () => {
        const { switchView } = setupWindow({
            current: null,
            cancel: VIEWS.settings
        })
        render(<LoginScreen />)

        fireEvent.click(screen.getByTitle('Отмена'))

        expect(loginContainer().style.display).toBe('none')
        expect(switchView).toHaveBeenCalledWith(null, VIEWS.settings)
    })

    test('a successful nickname login hides the overlay even when the target view is already shown', async () => {
        // Settings → login → Settings: switchView() alone is a no-op there, which is
        // exactly how the modal used to survive a successful login.
        const { switchView } = setupWindow({
            current: VIEWS.settings,
            success: VIEWS.settings
        })
        render(<LoginScreen />)

        await typeNickname('Notch')

        await waitFor(() => expect(loginContainer().style.display).toBe('none'))
        expect(window.AuthManager.addMojangAccount).toHaveBeenCalledWith('Notch', '')
        expect(switchView).not.toHaveBeenCalled()
    })

    test('a successful nickname login switches away from the login view', async () => {
        const { switchView } = setupWindow({
            current: VIEWS.login,
            success: VIEWS.landing
        })
        render(<LoginScreen />)

        await typeNickname('Notch')

        await waitFor(() => expect(loginContainer().style.display).toBe('none'))
        expect(switchView).toHaveBeenCalledWith(VIEWS.login, VIEWS.landing)
    })

    test('a missing success target still releases the overlay', async () => {
        setupWindow({ current: VIEWS.login })
        render(<LoginScreen />)

        await typeNickname('Notch')

        await waitFor(() => expect(loginContainer().style.display).toBe('none'))
    })

    test('a rejected login keeps the modal open and reports the error', async () => {
        setupWindow({ current: VIEWS.login, success: VIEWS.landing })
        window.AuthManager.addMojangAccount.mockRejectedValue(new Error('boom'))
        render(<LoginScreen />)

        await typeNickname('Notch')

        await waitFor(() => expect(screen.getByText(/Ошибка при добавлении аккаунта/)).toBeTruthy())
        expect(loginContainer().style.display).not.toBe('none')
    })

    test('rejects nicknames that are too short without leaving the modal', async () => {
        setupWindow({ current: VIEWS.login, success: VIEWS.landing })
        render(<LoginScreen />)

        await typeNickname('ab')

        expect(screen.getByText(/Некорректный никнейм/)).toBeTruthy()
        expect(window.AuthManager.addMojangAccount).not.toHaveBeenCalled()
        expect(loginContainer().style.display).not.toBe('none')
    })

    test('hides the back button on a first run with no accounts', () => {
        setupWindow({ current: VIEWS.login, success: VIEWS.landing, accounts: 0 })
        window.loginCancelAllowed = false
        render(<LoginScreen />)

        expect(screen.queryByTitle('Отмена')).toBeNull()
    })

    test('offers a way out when a stale cancel flag would otherwise trap the user', () => {
        setupWindow({ current: VIEWS.login, success: VIEWS.landing, accounts: 1 })
        window.loginCancelAllowed = false
        render(<LoginScreen />)

        expect(screen.getByTitle('Отмена')).toBeTruthy()
    })
})
