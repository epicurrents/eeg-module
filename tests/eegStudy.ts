/**
 * The study an EEG recording is read from, for tests that construct one.
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import type { StudyContext } from '@epicurrents/core/types'

/**
 * A study carrying `channels` and `header` in `meta`, the two things an EEG recording is built from.
 * @param channels - Channel descriptors, as an importer writes them.
 * @param header - The file header, as an importer writes it.
 * @param name - Study name; a recording is not built from a study without one.
 */
export const eegStudy = (channels: unknown, header: unknown, name = 'study') => ({
    name,
    files: [],
    meta: { channels, header },
}) as unknown as StudyContext
