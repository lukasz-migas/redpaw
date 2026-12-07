/** The repos on the board, so links to their issues can stay in the app (ADR 0014). */

import { createContext } from "react";

/** Lower-cased slugs ("owner/name") of the repos on the board. */
export const BoardSlugs = createContext<ReadonlySet<string>>(new Set());
