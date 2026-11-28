/**
 * Epicurrents EEG scalp topography.
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import EegSurfaceFieldMap from './EegSurfaceFieldMap'
import EegTopogram, { projectToHeadDisc } from './EegTopogram'
import { DEFAULT_DIVERGING_RAMP, rampFromHex, rampFromSettingsColors, sampleRamp } from './colorRamp'
import {
    getElectrodePosition,
    getHomologousElectrode,
    getInverseDistanceWeights,
    proposeNeighbours,
    resolveMontageElectrodes,
} from './electrodes'

export {
    DEFAULT_DIVERGING_RAMP,
    EegSurfaceFieldMap,
    EegTopogram,
    getElectrodePosition,
    getHomologousElectrode,
    getInverseDistanceWeights,
    projectToHeadDisc,
    proposeNeighbours,
    rampFromHex,
    rampFromSettingsColors,
    resolveMontageElectrodes,
    sampleRamp,
}
