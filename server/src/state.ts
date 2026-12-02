// Runtime index state.
//  - indexDir: absolute path to the current 00_INDEX_SCREENSHOTS folder — where
//    the search agent and the /screenshots route read from, and where the
//    favorites file lives.
//  - targetDir: the assembly folder that was indexed (parent of indexDir) —
//    used to look up each part's .prt/.asm type.
export const indexState: { indexDir: string | null; targetDir: string | null } = {
  indexDir: null,
  targetDir: null,
};
