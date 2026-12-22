/**
 * Exhaustive checks for the RAM slider math.
 *
 * The regression this guards against: percentage math used to leave values
 * like 3.9999999999999996 in the slider attribute, which was formatted as
 * "4095.9999999999995M" and rejected by the JVM with
 * "Invalid maximum heap size".
 */

const {
    calculateRangeSliderMeta,
    calculateRangeSliderMetaValues,
    snapSliderValue,
    sliderValueToRamString,
    ramStringToSliderValue
} = require('@ui/util/ramSlider.js')

const RANGES = [
    { min: 1, max: 12, step: 0.5 },
    { min: 3, max: 8, step: 0.5 },
    { min: 1, max: 12, step: 0.25 },
    { min: 1, max: 12, step: 0.1 }
]

describe('RAM slider math across every notch', () => {
    for (const range of RANGES) {
        test(`all positions for min=${range.min} max=${range.max} step=${range.step} produce integer MB`, () => {
            const meta = calculateRangeSliderMetaValues(range.min, range.max, range.step)
            const ticks = Math.round(meta.ticks)

            expect(Number.isFinite(meta.inc)).toBe(true)
            expect(meta.inc).toBeGreaterThan(0)

            for (let i = 0; i <= ticks; i++) {
                const expectedGb = range.min + i * range.step
                const notch = i * meta.inc

                // Simulate mouse percentages landing anywhere inside the snap zone.
                for (const offset of [-0.49, -0.1, 0, 0.1, 0.49]) {
                    const perc = notch + offset * meta.inc
                    if (perc < 0 || perc > 100) continue

                    const nearestNotch = Number(perc / meta.inc).toFixed(0) * meta.inc
                    const rawValue = meta.min + (meta.step * (nearestNotch / meta.inc))
                    const snapped = snapSliderValue(meta, rawValue)

                    expect(snapped).toBeCloseTo(expectedGb, 6)

                    const ram = sliderValueToRamString(snapped)
                    expect(ram).toMatch(/^\d+M$/)

                    const mb = Number(ram.slice(0, -1))
                    expect(Number.isInteger(mb)).toBe(true)
                    expect(mb).toBe(Math.round(expectedGb * 1024))
                }
            }
        })
    }
})

describe('calculateRangeSliderMeta', () => {
    test('reads min/max/step from element attributes', () => {
        const element = {
            getAttribute: name => ({ min: '1', max: '12', step: '0.5' })[name]
        }
        const meta = calculateRangeSliderMeta(element)
        expect(meta).toMatchObject({ min: 1, max: 12, step: 0.5, ticks: 22, inc: 100 / 22 })
    })
})

describe('snapSliderValue', () => {
    test('returns raw value for invalid input or invalid step', () => {
        expect(Number.isNaN(snapSliderValue({ min: 1, step: 0.5 }, NaN))).toBe(true)
        expect(snapSliderValue({ min: 1, step: 0 }, 3.3)).toBe(3.3)
        expect(snapSliderValue({ min: 1, step: undefined }, 3.3)).toBe(3.3)
        expect(snapSliderValue(null, 3.3)).toBe(3.3)
    })
})

describe('sliderValueToRamString', () => {
    test('rounds float residue to whole megabytes', () => {
        expect(sliderValueToRamString(3.9999999999999996)).toBe('4096M')
        expect(sliderValueToRamString(0.5)).toBe('512M')
        expect(sliderValueToRamString('3.5')).toBe('3584M')
        expect(sliderValueToRamString(12)).toBe('12288M')
    })

    test('rejects invalid or non-positive values', () => {
        expect(sliderValueToRamString(0)).toBeNull()
        expect(sliderValueToRamString(-1)).toBeNull()
        expect(sliderValueToRamString('nope')).toBeNull()
        expect(sliderValueToRamString(NaN)).toBeNull()
        expect(sliderValueToRamString(Infinity)).toBeNull()
        expect(sliderValueToRamString(0.0001)).toBeNull()
    })
})

describe('ramStringToSliderValue', () => {
    test('parses gigabytes and megabytes', () => {
        expect(ramStringToSliderValue('4G')).toBe(4)
        expect(ramStringToSliderValue('3.5G')).toBe(3.5)
        expect(ramStringToSliderValue('3584M')).toBe(3.5)
        expect(ramStringToSliderValue('4096m')).toBe(4)
        expect(ramStringToSliderValue(' 2 G ')).toBe(2)
        expect(ramStringToSliderValue(4)).toBe(4)
    })

    test('returns NaN for invalid input', () => {
        expect(Number.isNaN(ramStringToSliderValue('invalid'))).toBe(true)
        expect(Number.isNaN(ramStringToSliderValue(null))).toBe(true)
        expect(Number.isNaN(ramStringToSliderValue(undefined))).toBe(true)
        expect(Number.isNaN(ramStringToSliderValue(NaN))).toBe(true)
        expect(Number.isNaN(ramStringToSliderValue('9'.repeat(400) + 'G'))).toBe(true)
    })
})
