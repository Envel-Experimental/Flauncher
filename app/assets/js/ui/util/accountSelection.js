/**
 * Switches the selected auth account and refreshes every UI surface that
 * depends on it.
 *
 * The settings account selector used to write the selection directly into
 * ConfigManager. ConfigManager was saved on "Done", but nothing told the rest
 * of the UI to repaint, so the landing profile widget (top-right avatar and
 * username) kept showing the previous account until the launcher restarted.
 * Keeping this flow in one place makes it testable and impossible to forget a
 * step at a call site.
 *
 * @param {string} uuid UUID of the account to select.
 * @param {object} deps Injected dependencies.
 * @param {object} deps.configManager ConfigManager-like object.
 * @param {function} [deps.updateSelectedAccount] Landing profile repaint.
 * @param {function} [deps.validateSelectedAccount] Background token validation.
 * @param {function} [deps.logError] Error logger, defaults to console.error.
 * @returns {Promise<object|null>} The newly selected account, or null if the
 * switch did not happen.
 */
export async function applySelectedAccount(uuid, deps = {}) {
    const {
        configManager,
        updateSelectedAccount,
        validateSelectedAccount,
        logError = (message, error) => console.error(message, error)
    } = deps

    if (!configManager || typeof uuid !== 'string' || uuid.length === 0) {
        return null
    }

    let account = null
    try {
        account = configManager.setSelectedAccount(uuid)
    } catch (error) {
        logError('[AccountSelection] Failed to store selected account:', error)
        return null
    }

    if (account == null) {
        return null
    }

    try {
        await configManager.save()
    } catch (error) {
        // A failed write must not leave the UI showing the previous account.
        logError('[AccountSelection] Failed to persist selected account:', error)
    }

    if (typeof updateSelectedAccount === 'function') {
        try {
            updateSelectedAccount(account)
        } catch (error) {
            logError('[AccountSelection] Failed to update account UI:', error)
        }
    }

    if (typeof validateSelectedAccount === 'function') {
        // Validation is asynchronous and may report its own failures.
        Promise.resolve()
            .then(() => validateSelectedAccount())
            .catch((error) => logError('[AccountSelection] Failed to validate selected account:', error))
    }

    return account
}

/**
 * Wires the account select buttons in the Settings view.
 *
 * Extracted from the view so the click behaviour (label swap + immediate
 * selection repaint) can be tested without booting the whole settings screen.
 *
 * @param {HTMLCollection|NodeList|Array} buttons Select buttons.
 * @param {object} deps Injected dependencies.
 * @param {function} deps.getUuid Resolves the account UUID for a button.
 * @param {string} deps.selectedLabel Label for the selected button.
 * @param {string} deps.unselectedLabel Label for the other buttons.
 * @param {function} deps.onSelect Called with the UUID of the chosen account.
 * @param {function} [deps.logError] Error logger.
 */
export function bindAccountSelector(buttons, deps = {}) {
    const { getUuid, selectedLabel, unselectedLabel, onSelect } = deps
    const list = Array.from(buttons || [])

    for (const button of list) {
        button.onclick = async () => {
            if (button.hasAttribute('selected')) {
                return
            }

            for (const other of list) {
                if (other.hasAttribute('selected')) {
                    other.removeAttribute('selected')
                    other.innerHTML = unselectedLabel
                }
            }
            button.setAttribute('selected', '')
            button.innerHTML = selectedLabel

            await onSelect(getUuid(button))
        }
    }

    return list
}
