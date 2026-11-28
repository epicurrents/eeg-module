/**
 * Epicurrents EEG module entry point.
 * @package    epicurrents/eeg-module
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import {
    EegAmplitudeIntegratedTrend,
    EegEvent,
    EegLabel,
    EegMontage,
    EegMontageChannel,
    EegSetup,
    EegSourceChannel,
    EegVideo,
} from './components'
import EegRecording from './EegRecording'
import EegService from './service/EegService'
import EegStudyLoader from './loader/EegStudyLoader'
import { HED_STANDARD, createHedScoreTermIndex, hedSchemaMeta, loadHedScoreIndex } from './hed'
import {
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
} from './topography'
import runtime from './runtime'
import settings from './config'
import { resolveAeegDerivation } from './util/derivation'

const modality = 'eeg'

export {
    DEFAULT_DIVERGING_RAMP,
    EegAmplitudeIntegratedTrend,
    EegEvent,
    EegLabel,
    EegMontage,
    EegMontageChannel,
    EegRecording,
    EegService,
    EegSetup,
    EegSourceChannel,
    EegStudyLoader,
    EegSurfaceFieldMap,
    EegTopogram,
    EegVideo,
    HED_STANDARD,
    createHedScoreTermIndex,
    getElectrodePosition,
    getHomologousElectrode,
    getInverseDistanceWeights,
    hedSchemaMeta,
    loadHedScoreIndex,
    modality,
    projectToHeadDisc,
    proposeNeighbours,
    rampFromHex,
    rampFromSettingsColors,
    resolveAeegDerivation,
    resolveMontageElectrodes,
    runtime,
    sampleRamp,
    settings,
}
