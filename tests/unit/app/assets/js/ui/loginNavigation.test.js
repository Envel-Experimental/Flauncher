/**
 * Regression tests for the "trapped in the nickname login modal" bug.
 *
 * Symptom: a Microsoft account fails its token refresh, the launcher offers to sign
 * in again, the user is dropped on the nickname screen, and neither the back button
 * nor a successful offline login moves them anywhere. The only escape was killing
 * the whole application.
 */

const { resolveLoginTarget } = require('../../../../../../app/assets/js/ui/react/components/loginNavigation')

const VIEWS = {
    landing: '/landing',
    login: '/login',
    settings: '/settings',
    welcome: '/welcome'
}

describe('resolveLoginTarget', () => {
    test('keeps an explicit, distinct destination', () => {
        expect(resolveLoginTarget(VIEWS.settings, {
            currentView: VIEWS.login,
            loginView: VIEWS.login,
            fallbackView: VIEWS.landing
        })).toBe(VIEWS.settings)
    })

    test('falls back when the destination is the login view itself', () => {
        // This is the exact value the first-run and delete-account flows used to store.
        expect(resolveLoginTarget(VIEWS.login, {
            currentView: VIEWS.login,
            loginView: VIEWS.login,
            fallbackView: VIEWS.settings
        })).toBe(VIEWS.settings)
    })

    test('falls back when the destination is missing', () => {
        for (const configured of [undefined, null, '']) {
            expect(resolveLoginTarget(configured, {
                currentView: VIEWS.login,
                loginView: VIEWS.login,
                fallbackView: VIEWS.settings
            })).toBe(VIEWS.settings)
        }
    })

    test('keeps a destination that matches the already visible view', () => {
        // The modal is an overlay: returning to the view underneath is a real
        // destination, the caller just has to hide the overlay explicitly.
        expect(resolveLoginTarget(VIEWS.settings, {
            currentView: VIEWS.settings,
            loginView: VIEWS.login,
            fallbackView: VIEWS.landing
        })).toBe(VIEWS.settings)
    })

    test('resolves a success target during startup when no view is known yet', () => {
        // validateSelectedAccount() runs before the initial view is resolved, so the
        // previously stored getCurrentView() was empty and the post-login switch did
        // nothing at all.
        expect(resolveLoginTarget(undefined, {
            currentView: null,
            loginView: VIEWS.login,
            fallbackView: VIEWS.landing
        })).toBe(VIEWS.landing)
    })

    test('returns null instead of throwing when nothing can be resolved', () => {
        expect(resolveLoginTarget(undefined, {
            currentView: null,
            loginView: VIEWS.login,
            fallbackView: undefined
        })).toBeNull()

        expect(resolveLoginTarget(VIEWS.login, {
            currentView: VIEWS.login,
            loginView: VIEWS.login,
            fallbackView: null
        })).toBeNull()
    })

    test('is never a no-op for the login view', () => {
        const views = {
            currentView: VIEWS.login,
            loginView: VIEWS.login,
            fallbackView: VIEWS.settings
        }

        for (const configured of [undefined, null, VIEWS.login, VIEWS.landing, VIEWS.settings]) {
            const resolved = resolveLoginTarget(configured, views)
            expect(resolved).toBeTruthy()
            expect(resolved).not.toBe(VIEWS.login)
        }
    })
})
