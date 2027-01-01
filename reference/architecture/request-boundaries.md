# Request boundaries, list pagination and record budgets (#238)

Every custom (non-Auth.js) mutation reads its body through `src/lib/api/requestBody.ts`; no route
calls `request.json()` directly. The bounds live in `src/lib/api/limits.ts` and must not be
duplicated as local literals.

## Body contract (`readJsonObject`)

| Condition                                                              | Status |
| ---------------------------------------------------------------------- | ------ |
| Declared or actual body over the cap                                   | 413    |
| Missing/wrong media type, non-UTF-8 charset, any encoding but identity | 415    |
| Empty/whitespace, malformed UTF-8/JSON, `null`, array, primitive       | 400    |

- Caps: default/diagram create 1 MiB (`MAX_BODY_BYTES`), diagram PUT 2 MiB
  (`MAX_DIAGRAM_PUT_BYTES`), preferences/member metadata 64 KiB (`MAX_METADATA_BYTES`).
- Actual streamed bytes are counted; `Content-Length` is only an early hint. An overflowing stream
  is cancelled without awaiting it.
- `allowEmpty` permits a **zero-byte** body (or a parsed empty object) for bodyless DELETEs; a
  zero-byte body is accepted before the media check so ordinary `DELETE` requests without a
  content type keep working. Nonempty DELETE bodies are refused by the route before any write.
- Field-level limits still apply after parsing: decoded code ≤ 512 KiB, encoded code
  (`JSON.stringify`) ≤ 768 KiB, comment ≤ 4000 characters. Under-body over-field values are 400.
- The final normalized stored diagram record is ≤ 4 MiB; an overflow is 413 before publication.

## Lists (`readPagination`, `collectWithinBudget`, `fetchAllPages`)

- Both `limit`/`offset` absent → `100/0`. Otherwise exactly one each; `limit` 1–100, `offset`
  0–100 000, decimal digits only. Duplicate, unpaired, empty, zero-limit, negative, fraction,
  exponent, sign, space and non-finite values are 400 `Invalid limit or offset`.
- `after=<file-id>` is a position token (≤ 250 chars) paired with `limit` and `offset=0`. An absent
  anchor is 409 `list_changed`; the client refetches from the start once.
- Lists authorize/filter first, then count and page. A page is the largest consecutive prefix whose
  exact serialized JSON body (including envelope and total) is ≤ 4 259 840 bytes and ≤ 100 items.
  An oversized first record is 413, never skipped.
- `X-LiveMaid-Next-Offset` carries the actual next offset, even after a short byte-limited page.
  `X-LiveMaid-Next-After` replaces it once the numeric offset passes 100 000. Absence of both means
  the collection truly ended; clients follow the header, never the page length.

Diagram lists keep `{ items, total }`; folder/member/comment lists keep arrays. The diagram/folder
list route scans one full record at a time, keeps only the best `offset+limit` sort-key metadata
(bounded min-heap; two passes for an `after` cursor), then reloads only the selected page inside the
held store lock. The member list counts and pages in Mongo (`$sort`/`$skip`/`$limit` before the users
lookup) and never materializes the whole workspace.
