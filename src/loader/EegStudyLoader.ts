/**
 * Epicurrents EEG study loader.
 * @package    epicurrents/eeg-module
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import { BiosignalStudyLoader } from '@epicurrents/core'
import type {
    BiosignalConfig,
    ConfigStudyLoader,
    FileFormatImporter,
    FileFormatExporter,
    FileSystemItem,
    MemoryManager,
    StudyContext,
    StudyListing,
} from '@epicurrents/core/types'
import EegRecording from '../EegRecording'
import type { EegResource } from '../types'
import Log from 'scoped-event-log'

const SCOPE = 'EegStudyLoader'

export default class EegStudyLoader extends BiosignalStudyLoader {

    constructor (name: string, modalities: string[], importer: FileFormatImporter, exporter?: FileFormatExporter) {
        super(name, modalities, importer, exporter)
    }

    get resourceModality () {
        return 'eeg'
    }

    /**
     * Claim a loaded `study` for the EEG modality. The format importers are modality-agnostic and
     * stamp their data files as a generic `signal`; every EEG loading path has to narrow that, or
     * services looking up their data file by modality find nothing.
     *
     * Every signal file is claimed, not just the first: a study loaded from a directory may be
     * assembled from several of them, and one claimed file would present the study to the service
     * as whichever member happened to sort first.
     */
    protected _claimAsEeg (study: StudyContext | null): StudyContext | null {
        if (!study) {
            return null
        }
        study.modality = 'eeg'
        for (const file of study.files) {
            if (file.modality === 'signal') {
                file.modality = 'eeg'
            }
        }
        return study
    }

    /**
     * Construct the resource of a study, unloaded. A subclass building on the EEG recording overrides this and
     * inherits the study checks around it; the memory budget check is the recording's own, run when it loads.
     * @param name - Recording name.
     * @param source - The study the recording is read from; absent for a listed recording.
     * @param getWorker - Gives the file worker when the recording loads.
     * @param memoryManager - The application's memory manager, if one is registered.
     * @param config - Resource overrides.
     */
    protected _createRecording (
        name: string,
        source: StudyContext | undefined,
        getWorker: () => Worker | null,
        memoryManager?: MemoryManager,
        config?: BiosignalConfig
    ): EegResource {
        return new EegRecording(name, source, getWorker, memoryManager, config)
    }

    /**
     * The importer's EEG worker. A recording asks for it when it loads, not when it is created.
     */
    protected _getFileWorker () {
        return this._studyImporter?.getFileTypeWorker('eeg') ?? null
    }

    createListedResource (listing: StudyListing) {
        // Kept out of `_resources`: that list is what a read study's resource is found in by index, and a listing
        // entered between a read and its `getResource` would take the read study's place. The recording takes the
        // modality it is listed under, which the loader has been checked to support.
        return this._createRecording(
            listing.name,
            undefined,
            () => this._getFileWorker(),
            this._memoryManager || undefined,
            listing.modality ? { modality: listing.modality } : undefined
        )
    }

    async getResource (idx: number | string = -1): Promise<EegResource | null> {
        const loaded = await super.getResource(idx)
        if (loaded) {
            return loaded as EegResource
        } else if (!this._study) {
            return null
        }
        if (!EegRecording.isCompleteStudy(this._study)) {
            Log.error(
                `Cannot construct an EEG resource from given study context; it is missing required properties.`,
            SCOPE)
            return null
        }
        // Built unloaded, as a listed recording is: the loader that opened the study loads it straight after.
        const recording = this._createRecording(
            this._study.name,
            this._study,
            () => this._getFileWorker(),
            this._memoryManager || undefined
        )
        recording.state = 'loaded'
        this._resources.push(recording)
        // Clear the loaded study.
        this._study = null
        return recording
    }

    public async loadFromDirectory (
        dir: FileSystemItem,
        config?: ConfigStudyLoader
    ): Promise<StudyContext | null> {
        return this._claimAsEeg(await super.loadFromDirectory(dir, config))
    }

    public async loadFromFile (
        file: File,
        config?: ConfigStudyLoader,
        preStudy?: StudyContext
    ): Promise<StudyContext | null> {
        return this._claimAsEeg(await super.loadFromFile(file, config, preStudy))
    }

    public async loadFromUrl (
        fileUrl: string,
        config?: ConfigStudyLoader,
        preStudy?: StudyContext
    ): Promise<StudyContext | null> {
        return this._claimAsEeg(await super.loadFromUrl(fileUrl, config, preStudy))
    }
}
