/** Where the K3 case keeps what it builds: under .local, which is never committed. */
import path from 'node:path'

const DIRECTORY = path.join('.local', 'sim-k3')
export const K3_STATE_FILE = path.join(DIRECTORY, 'state.json')
export const K3_FILES_DIRECTORY = path.join(DIRECTORY, 'files')
export const k3File = (year: number, type: 'pdf' | 'xhtml') => path.join(K3_FILES_DIRECTORY, `arsredovisning-k3-${year}.${type}`)
