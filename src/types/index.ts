/**
 * Epicurrents EEG module types.
 * @package    epicurrents/eeg-module
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import type {
    BiosignalAnnotationEvent,
    BiosignalChannel,
    BiosignalHeaderSignal,
    BiosignalMontage,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageTemplate,
    BiosignalResource,
    BiosignalSetup,
    BiosignalStudyProperties,
    BiosignalTrendType,
    ConfigBiosignalSetup,
    ConfigMapChannels,
    SourceChannel,
    UrlAccessOptions,
    VideoAttachment,
} from '@epicurrents/core/types'
import { type EegModuleSettings, type TrendDerivation } from './config'
import type {
    HedSchemaMeta,
    HedScoreIndex,
    HedScoreSchema,
    HedScoreTerm,
    HedScoreTermIndex,
    HedScoreUnitClass,
} from './hed'
import type {
    DivergingRamp,
    EegSurfaceFieldMapInterface,
    EegTopogramInterface,
    EncodedFieldMap,
    FieldMapChannelMatch,
    Isoline2D,
    Isoline3D,
    Point3D,
    Rgb,
} from './topography'
/**
 * Properties expected of an EEG file header signal.
 */
export type EegHeaderSignal = BiosignalHeaderSignal & {
    signal: Float32Array
}
/**
 * Resource containing primarily EEG signals.
 */
export interface EegResource extends BiosignalResource {
    // Properties
    channels: SourceChannel[]
    /** Maximum number of samples in a record of displayed signals. */
    maxSampleCount: number
    /** Maximum sampling rate of displayed signals. */
    maxSamplingRate: number
    /**
     * Whether initial setup has added every montage this recording makes for itself: the default and extra montages
     * for an EEG recording, and whatever a subclass adds in their place. A viewer waits for this rather than counting
     * montages against the settings, because the number depends on the recording. Never reset once true.
     */
    montagesReady: boolean
    /**
     * Register one cascade montage per entry whose source candidates resolve against the keyed setup on this recording.
     * The `entriesBySetup` map mirrors the `extraMontages` shape: setup name → entries that should build against that
     * setup. For each entry, candidates are tried in priority order against the keyed setup; the first one whose name
     * or label matches a channel wins. Entries whose candidates all fail to resolve are silently skipped, as are setups
     * not registered on this recording.
     * @param entriesBySetup - Per-setup cascade definitions; see `EegCascadeMontage` for the per-row slice semantics.
     */
    addCascadeMontagesFromEntries (entriesBySetup: {
        [setup: string]: {
            id: string,
            label: string,
            candidates: string[],
            rowCount: number,
            pageLength: number,
            /** Initial sensitivity for the cascade montage (units match the recording's). */
            sensitivity?: number,
            /** Initial highpass filter (Hz). 0 or omitted = off. */
            highpass?: number,
            /** Initial lowpass filter (Hz). 0 or omitted = off. */
            lowpass?: number,
            /** Initial notch filter (Hz). 0 or omitted = off. */
            notch?: number,
        }[]
    }): Promise<void>
    /**
     * Add a new montage to the resource.
     * @param name - Unique name for the montage.
     * @param label - Human-readable label for the montage (displayed in UI).
     * @param setup - Electrode setup to use.
     * @param template - Channel template for the montage; a grouped template naming a base is resolved against the templates of the same setup, so its base is added first.
     * @param config - Additional configuration for the montage.
     * @returns Promise that resolves with the created montage or null of an error occurred.
     */
    addMontage (
        name: string,
        label: string,
        setup: BiosignalSetup | string,
        template?: BiosignalMontageTemplate | BiosignalMontageGroupedTemplate,
        config?: ConfigMapChannels
    ): Promise<BiosignalMontage|null>
    /**
     * Add a new setup to the resource.
     * @param config - Channel configuration for the setup.
     * @param channels - Raw source channels to create the setup for (defaults to existing recording channels).
     * @returns The created setup.
     */
    addSetup (config: ConfigBiosignalSetup, channels?: BiosignalChannel[]): BiosignalSetup
    /**
     * Clear all previously-enabled trend types. Call before {@link EegResource.ensureTrendSetup} when
     * switching trend types, so that a type enabled for the previous selection does not keep building
     * alongside the new one.
     */
    clearTrendTypes (): void
    /**
     * Request setup of the given trend type, so that the type builds on this and every later setup
     * pass regardless of what auto-computes. Idempotent.
     *
     * Setup is scheduled immediately and works from whatever signal is already cached, so a type
     * requested before the first epoch is cached builds as soon as one is; the `signalCacheStatus`
     * listener then extends the computation as more data arrives.
     * @param type - Trend type to enable.
     */
    ensureTrendSetup (type?: BiosignalTrendType): void
    /**
     * Prepare the resource for display without activating it, so that switching to it later is
     * immediate: allocate its buffer, build its montages and fill its signal cache.
     *
     * Activation does this by itself, and only once, so calling this is never required — it moves
     * the cost earlier, to a moment where the user is looking at something else. That is what makes
     * a queued-review workflow feel instant: prepare the next recording while the reviewer is still
     * reading the current one, and the switch costs nothing but a redraw.
     *
     * Safe to call more than once and safe to call on a recording that is later activated normally;
     * the second call finds the work done and returns. The resource must have been prepared (be in
     * the `ready` state) first — preloading an unprepared recording is a no-op and logs a warning.
     *
     * @returns Promise that resolves with true when the recording is ready to display, false when
     *          it was not prepared or the setup failed.
     */
    preload (): Promise<boolean>
    /**
     * Prepare the worker for processing signals.
     * @param options - Access options for a source that needs them, such as an authorization header for a URL.
     * @returns Promise that resolves with true if the worker was prepared successfully.
     */
    prepare (options?: UrlAccessOptions): Promise<boolean>
    /**
     * Preview a montage being edited as the montage named `EegRecording.DRAFT_MONTAGE`, or remove the preview. The
     * template is checked as a user montage is, and the draft takes each new template in place, so previewing it
     * again and again costs no new worker. A template that cannot be used leaves the draft as it was.
     * @param setup - Name of the setup the montage is for.
     * @param template - The montage's grouped template, whatever its name; null removes the draft.
     * @returns Promise that resolves with the draft montage, null if there is none, and what was wrong with the
     *          template.
     */
    setDraftMontage (setup: string, template: BiosignalMontageGroupedTemplate | null): Promise<{
        montage: BiosignalMontage | null
        problems: string[]
    }>
    /**
     * Make the montages a user has defined available on this recording. The list replaces the previous one: a montage
     * no longer in it is removed, a changed one is rebuilt in place, and one for a setup the recording does not have is
     * left out. Each template is checked before it is used, since it comes from the user's storage, and its name must
     * start with `EegRecording.USER_MONTAGE_PREFIX`. Changes run one at a time, in the order they were asked for. The
     * montages can only be made once the recording has set up its own; see {@link montagesReady}.
     * @param montages - The user's montages.
     * @returns Promise that resolves with what was wrong with each montage that was made or changed, by name.
     */
    setUserMontages (montages: EegUserMontage[]): Promise<Record<string, string[]>>
}

/** An annotation event on an EEG resource. The modality adds no members of its own to the base event. */
export type EegResourceEvent = BiosignalAnnotationEvent

export type EegStudyProperties = BiosignalStudyProperties & {
    videos?: VideoAttachment[]
}
/** A montage a user has defined, for the setup it was made on. */
export type EegUserMontage = {
    /** Name of the setup the montage is for. */
    setup: string
    /** The montage's grouped template; its name starts with `EegRecording.USER_MONTAGE_PREFIX`. */
    template: BiosignalMontageGroupedTemplate
}

export {
    DivergingRamp,
    EegModuleSettings,
    EegSurfaceFieldMapInterface,
    EegTopogramInterface,
    EncodedFieldMap,
    FieldMapChannelMatch,
    HedSchemaMeta,
    HedScoreIndex,
    HedScoreSchema,
    HedScoreTerm,
    HedScoreTermIndex,
    HedScoreUnitClass,
    Isoline2D,
    Isoline3D,
    Point3D,
    Rgb,
    TrendDerivation,
}
