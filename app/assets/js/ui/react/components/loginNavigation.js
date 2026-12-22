/**
 * Navigation helpers for the nickname login modal.
 *
 * The modal can be reached from several flows (first run, Settings → Add account,
 * account recovery after a failed token refresh). Each flow used to store its own
 * destination in globals, and one flow stored the login view itself. That made both
 * the back button and the post-login switch a silent no-op, trapping the user inside
 * the modal with no way back to Settings (and therefore no way to re-sign in to
 * Microsoft).
 *
 * These helpers make the fallback explicit so a missing or self-referential target
 * can never turn navigation into a no-op.
 */

/**
 * Resolve where the login modal should navigate to.
 *
 * @param {string|null|undefined} configured Destination requested by the caller.
 * @param {Object} [views]
 * @param {string|null|undefined} views.loginView The login view itself.
 * @param {string|null|undefined} views.fallbackView Destination used when the
 *        configured target is missing or would keep the user on the modal.
 * @returns {string|null} A view to switch to, or null when nothing is known.
 */
export function resolveLoginTarget(configured, { loginView, fallbackView } = {}) {
    if (!configured) return fallbackView || null
    if (configured === loginView) return fallbackView || null
    // Staying on the current view is legitimate: the modal is a separate overlay that
    // the caller hides explicitly, so a same-view target must not be rewritten.
    return configured
}

/**
 * Hide the nickname login overlay.
 *
 * The overlay is a standalone element layered above the views, so switchView() only
 * hides it when it happens to be the "current" view. Leaving the modal through any
 * other path (same-view target, early return, failed switch) left it on screen and
 * the user had to kill the process to get rid of it.
 *
 * @param {Document} [doc] Document to operate on.
 */
export function hideLoginOverlay(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || typeof doc.getElementById !== 'function') return

    const container = doc.getElementById('loginContainer')
    if (container) {
        container.style.display = 'none'
        container.style.opacity = ''
    }

    const videoControls = doc.getElementById('video-controls-overlay')
    if (videoControls) {
        videoControls.style.display = ''
    }
}
