import { homedir } from 'node:os'
import { join } from 'node:path'

/** A folder someone typed, with a leading `~` read as this Node's home folder, the way a shell would.
 *  Done on the Node because a remote Node's home isn't the client's. `~user` stays as typed. */
export const expandHome = (path: string, home = homedir()): string =>
  path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
