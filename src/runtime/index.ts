/**
 * Epicurrents EEG module.
 * @package    epicurrents/eeg-module
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import { logInvalidMutation } from '@epicurrents/core/runtime'
import { Log } from 'scoped-event-log'
import { safeObjectFrom } from '@epicurrents/core/util'
import type {
    DataResource,
    RuntimeResourceModule,
    RuntimeResourceModuleConfig,
    SafeObject,
    StateManager,
} from '@epicurrents/core/types'
import type { EegResource } from '../types'

const SCOPE = 'eeg-runtime-module'

const EEG = safeObjectFrom({
    moduleName: {
        code: 'eeg',
        full: 'Electroencephalography',
        short: 'EEG',
    },
    // eslint-disable-next-line @typescript-eslint/require-await -- the module contract returns a promise.
    async applyConfiguration (config: RuntimeResourceModuleConfig) {
        // Module name.
        if (config.moduleName?.full) {
            EEG.moduleName.full = config.moduleName.full
        }
        if (config.moduleName?.short) {
            EEG.moduleName.short = config.moduleName.short
        }
    },
    setPropertyValue (property: string, value: unknown, resource?: DataResource, state?: StateManager) {
        // EEG-specific property mutations
        const activeRes = resource
                          ? resource as EegResource
                          : state
                            ? state.APP.activeDataset?.activeResources[0] as EegResource
                            : null
        if (!activeRes) {
            return
        }
        if (property === 'active-montage') {
            if (
                typeof value !== 'string' &&
                typeof value !== 'number' &&
                value !== null
            ) {
                logInvalidMutation(property, value, SCOPE)
                return
            }
            if (activeRes.activeMontage !== undefined) {
                activeRes.setActiveMontage(value).catch((e: unknown) => {
                    Log.error(`Setting the active montage failed.`, SCOPE,
                              e instanceof Error ? e : new Error(String(e)))
                })
            }
        } else if (property === 'montage-group') {
            // Show or hide a group of the active montage: `{ name, enabled, laterality? }`, both sides of a pair
            // without `laterality`.
            const group = value as { enabled?: unknown, laterality?: unknown, name?: unknown } | null
            if (
                !group || typeof group !== 'object' || typeof group.name !== 'string' ||
                typeof group.enabled !== 'boolean' ||
                (group.laterality !== undefined && group.laterality !== 's' && group.laterality !== 'd')
            ) {
                logInvalidMutation(property, value, SCOPE, 'Value must be { name, enabled, laterality? }.')
                return
            }
            const montage = activeRes.activeMontage
            montage?.setGroupEnabled(group.name, group.enabled, group.laterality).catch((e: unknown) => {
                Log.error(`Showing or hiding a montage group failed.`, SCOPE,
                          e instanceof Error ? e : new Error(String(e)))
            })
        } else if (property === 'reset-montage-groups') {
            if (value !== true) {
                logInvalidMutation(property, value, SCOPE, 'Value must be true.')
                return
            }
            activeRes.activeMontage?.resetGroups().catch((e: unknown) => {
                Log.error(`Resetting the montage groups failed.`, SCOPE,
                          e instanceof Error ? e : new Error(String(e)))
            })
        } else if (property === 'highpass-filter') {
            if (typeof value !== 'number' || value < 0) {
                logInvalidMutation(property, value, SCOPE, 'Value must be a positive number.')
                return
            }
            if (activeRes.filters?.highpass !== undefined) {
                activeRes.setHighpassFilter(value).catch((e: unknown) => {
                    Log.error(`Setting the highpass filter failed.`, SCOPE,
                              e instanceof Error ? e : new Error(String(e)))
                })
            }
        } else if (property === 'lowpass-filter') {
            if (typeof value !== 'number' || value < 0) {
                logInvalidMutation(property, value, SCOPE, 'Value must be a positive number.')
                return
            }
            if (activeRes.filters?.lowpass !== undefined) {
                activeRes.setLowpassFilter(value).catch((e: unknown) => {
                    Log.error(`Setting the lowpass filter failed.`, SCOPE,
                              e instanceof Error ? e : new Error(String(e)))
                })
            }
        } else if (property === 'notch-filter') {
            if (typeof value !== 'number' || value < 0) {
                logInvalidMutation(property, value, SCOPE, 'Value must be a positive number.')
                return
            }
            if (activeRes.filters?.notch !== undefined) {
                activeRes.setNotchFilter(value).catch((e: unknown) => {
                    Log.error(`Setting the notch filter failed.`, SCOPE,
                              e instanceof Error ? e : new Error(String(e)))
                })
            }
        } else if (property === 'signal-polarity-inverted') {
            if (typeof value !== 'boolean') {
                logInvalidMutation(property, value, SCOPE, 'Value must be a boolean.')
                return
            }
            activeRes.setSignalPolarityInverted(value).catch((e: unknown) => {
                Log.error(`Setting the signal polarity failed.`, SCOPE,
                          e instanceof Error ? e : new Error(String(e)))
            })
        } else if (property === 'sensitivity') {
            if (typeof value !== 'number' || value <= 0) {
                logInvalidMutation(property, value, SCOPE, 'Value must be a positive number.')
                return
            }
            if (activeRes.sensitivity !== undefined) {
                activeRes.sensitivity = value
            }
        } else if (property === 'timebase') {
            if (typeof value !== 'number' || value <= 0) {
                logInvalidMutation(property, value, SCOPE, 'Value must be a positive number.')
                return
            }
            if (activeRes.timebase !== undefined) {
                activeRes.timebase = value
            }
        } else if (property === 'timebase-unit') {
            if (typeof value !== 'string' || value === '') {
                logInvalidMutation(property, value, SCOPE, 'Value must be a non-empty string.')
                return
            }
            if (activeRes.timebaseUnit !== undefined) {
                activeRes.timebaseUnit = value
            }
        }
    },
}) as SafeObject & RuntimeResourceModule
export default EEG
