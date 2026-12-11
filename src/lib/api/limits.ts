// Shared request/list/storage byte bounds (#238).
//
// Every route body reader, list response and stored-record publication uses these numbers. Keep this
// module dependency-free so storage, routes and clients can all import it without a cycle.

/** Default request body cap (also the diagram create cap). */
export const MAX_BODY_BYTES = 1_048_576;

/** Diagram PUT cap: two accepted boundary code strings plus ordinary metadata fit autosave. */
export const MAX_DIAGRAM_PUT_BYTES = 2_097_152;

/** Metadata-only routes (preferences, workspace members). */
export const MAX_METADATA_BYTES = 65_536;

/** Decoded UTF-8 snapshot/create code cap. */
export const MAX_CODE_BYTES = 524_288;

/** Encoded (UTF8 JSON.stringify) code cap, including quotes/escaping. */
export const MAX_CODE_JSON_BYTES = 786_432;

export const MAX_HISTORY_ENTRIES = 100;
export const MAX_HISTORY_BYTES = 2_097_152;

/** Exact normalized stored diagram record cap. */
export const MAX_RECORD_BYTES = 4_194_304;

/** Exact list response JSON body cap (4 MiB + 64 KiB envelope allowance). */
export const MAX_LIST_RESPONSE_BYTES = 4_259_840;

/** Page size cap for every paginated list. */
export const MAX_PAGE_ITEMS = 100;

/** Largest numeric `offset` before clients switch to the `after` cursor. */
export const MAX_PAGINATION_OFFSET = 100_000;

/** Diagram search term cap. */
export const MAX_SEARCH_LENGTH = 256;

/** A file-backed record id must fit a single path component with `.json` inside 255 bytes. */
export const MAX_FILE_ID_LENGTH = 250;

/** Explicit list continuation headers. Absence of both means the collection truly ended. */
export const NEXT_OFFSET_HEADER = "X-LiveMaid-Next-Offset";
export const NEXT_AFTER_HEADER = "X-LiveMaid-Next-After";
