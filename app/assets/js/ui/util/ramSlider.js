/**
 * Pure helpers for the RAM range sliders.
 *
 * Keep slider math here so every notch can be exhaustively tested without
 * booting the settings view. The JVM only accepts whole-megabyte -Xmx values,
 * so all conversions end up rounded to integer megabytes.
 */

/**
 * @param {number|string} min
 * @param {number|string} max
 * @param {number|string} step
 * @returns {{max: number, min: number, step: number, ticks: number, inc: number}}
 */
export function calculateRangeSliderMetaValues(min, max, step) {
    const meta = {
        max: Number(max),
        min: Number(min),
        step: Number(step)
    }
    meta.ticks = (meta.max - meta.min) / meta.step
    meta.inc = 100 / meta.ticks
    return meta
}

/**
 * @param {Element} v
 * @returns {{max: number, min: number, step: number, ticks: number, inc: number}}
 */
export function calculateRangeSliderMeta(v) {
    return calculateRangeSliderMetaValues(
        v.getAttribute('min'),
        v.getAttribute('max'),
        v.getAttribute('step')
    )
}

/**
 * Snap a raw slider value to the nearest step without floating-point residue.
 *
 * Percentage math produces values like 3.9999999999999996 for a 4G notch.
 * Rounding to a reasonable precision keeps the attribute readable while
 * preserving real fractional steps such as 0.5G.
 *
 * @param {{min: number, step: number}} sliderMeta
 * @param {number} rawValue
 * @returns {number}
 */
export function snapSliderValue(sliderMeta, rawValue) {
    if (!Number.isFinite(rawValue) || !Number.isFinite(sliderMeta?.step) || sliderMeta.step <= 0) {
        return rawValue
    }
    const snapped = Math.round(rawValue / sliderMeta.step) * sliderMeta.step
    return Number(snapped.toFixed(10))
}

/**
 * Convert a slider value in gigabytes to a JVM-safe RAM string in megabytes.
 *
 * Returns null for invalid or non-positive values so callers can skip the
 * setting instead of writing a broken value into config.json.
 *
 * @param {number|string} value
 * @returns {string|null}
 */
export function sliderValueToRamString(value) {
    const gb = Number(value)
    if (!Number.isFinite(gb) || gb <= 0) return null
    const mb = Math.round(gb * 1024)
    if (!Number.isFinite(mb) || mb <= 0) return null
    return `${mb}M`
}

/**
 * Parse a stored RAM string ("4G", "3584M", "3.5G") into slider gigabytes.
 *
 * Invalid values return NaN, matching the previous parseFloat fallback.
 *
 * @param {string|number} value
 * @returns {number}
 */
export function ramStringToSliderValue(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : NaN
    }
    if (typeof value !== 'string') return NaN

    const trimmed = value.trim()
    const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*([gm])$/i)
    if (!match) return Number.parseFloat(trimmed)

    const amount = Number(match[1])
    if (!Number.isFinite(amount)) return NaN
    return match[2].toLowerCase() === 'm' ? amount / 1024 : amount
}
