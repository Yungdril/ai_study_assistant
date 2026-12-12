# SmartPal staging verification procedure

This procedure is for an isolated staging backend, staging frontend, and staging Firebase project. It must not use production users, tokens, Firestore collections, or AI credentials.

## Configuration preflight

1. Set `VITE_DEPLOYMENT_ENV=staging` in the frontend build environment.
2. Set `VITE_API_BASE_URL` to the exact staging backend URL. A staging build fails at module initialization if this value is missing.
3. Set backend `FRONTEND_URL` to exactly one staging frontend origin. Do not use `*`.
4. Confirm backend and frontend `FIREBASE_PROJECT_ID` values refer to the same staging project.
5. Use a staging Firebase test user for User A and a separate staging test user for User B.

## Actual backend routes

Public connectivity routes:

- `GET /` returns the existing API running message.
- `GET /health` returns exactly `{"status":"ok"}` and does not require Firebase authentication.

Protected routes require `Authorization: Bearer <Firebase ID token>`:

- `GET /chat`
- `POST /chat`
- `POST /quiz`
- `POST /study-plan`
- `POST /upload-pdf`
- `POST /generate-flashcards`
- `POST /documents`
- `POST /documents/:documentId/chat`
- `POST /documents/:documentId/explain`
- `POST /documents/:documentId/study-chat`

Conversation list and message persistence use the frontend Firebase client helpers, not backend REST routes.

## Connectivity and authentication

1. Request `GET /` without a token. Expect HTTP 200.
2. Request `GET /health` without a token. Expect HTTP 200 and only `{"status":"ok"}`.
3. Request `POST /chat` without a token. Expect HTTP 401.
4. Log in through the staging frontend as User A.
5. Obtain a Firebase ID token and call a protected endpoint. Expect authentication to succeed.
6. Log out and repeat the protected request. Expect HTTP 401.
7. Repeat with an invalid token. Expect HTTP 401.

## Feature checks

Record HTTP status, response shape, Firebase involvement, AI provider reached, and error details for every request.

1. **General Chat:** `POST /chat`. Expect HTTP 200 and non-empty `reply`. Groq should be reached.
2. **Conversation persistence:** send a chat message through the frontend, reload, and confirm the conversation and messages reload for User A. Confirm User B cannot see them.
3. **Study Mode:** upload a document through `POST /documents`, then call `/documents/:documentId/study-chat`. Expect HTTP 200, answer, and sources. Groq should be reached.
4. **Quiz:** `POST /quiz` with a valid topic. Expect HTTP 200 and non-empty quiz output. Gemini should be reached.
5. **Flashcards:** `POST /generate-flashcards` with a valid PDF multipart field named `pdf`. Expect HTTP 200 and a non-empty flashcard array. Groq should be reached.
6. **Planner:** `POST /study-plan` with `subject`, `examDate` in `YYYY-MM-DD`, and `hoursPerDay`. Expect HTTP 200 and non-empty plan. Groq should be reached.
7. **PDF summary:** `POST /upload-pdf` with a valid PDF. Expect HTTP 200 and a non-empty summary. Gemini is attempted first, with Groq fallback only for configured temporary Gemini failures.
8. **Document questions:** call `/documents/:documentId/chat` and `/documents/:documentId/explain`. Expect HTTP 200 and sources. Groq should be reached.

## Persistence, ownership, and lifecycle

1. Upload a document as User A. Expect HTTP 201 from `POST /documents` with a document ID and chunk count.
2. Confirm the metadata document and `chunks` subcollection exist in staging Firestore.
3. Restart only the staging backend, then query the document as User A. Expect the document to reload from Firestore.
4. Query the same document as User B. Expect HTTP 404 and zero AI calls.
5. Confirm expired documents are unavailable at the exact TTL boundary and that cleanup removes expired metadata and chunks. Use staging-only data and either an approved staging clock-control method or the configured TTL wait. Do not alter production timestamps.

## CORS and rate limiting

1. From the exact staging frontend origin, send an OPTIONS request and an authenticated API request. Expect the matching `Access-Control-Allow-Origin` and success.
2. From an unrelated origin, repeat the request. Expect HTTP 403, not HTTP 500, and no wildcard CORS header.
3. Confirm production and staging use separate `FRONTEND_URL` values.
4. Exercise general, expensive, and upload limits with bounded staging traffic. Expect HTTP 429 after the configured thresholds and valid rate-limit headers.

## Provider failures

Using staging credentials only, test invalid or temporarily unavailable Groq and Gemini providers. Expect controlled HTTP 500 or 503 responses, no secret leakage, no AI call after a failed document retrieval, no cached incomplete document, and no leftover upload file. Restore the valid staging credentials after each test.

## Partial Firestore write tests

These tests require an existing Firestore emulator setup or an isolated staging test harness. Do not install packages or create Firebase resources as part of this procedure.

1. **Later chunk batch failure:** use a document with more than 400 chunks, allow metadata and the first chunk batch to commit, then force the next batch commit to fail. Expect the upload route to return HTTP 503, the in-memory document to be removed, and rollback to attempt deletion of metadata and all written chunks.
2. **Cleanup failure:** force rollback deletion to fail after the write failure. Confirm the original persistence error is retained, `persistenceCleanupError` is logged, the request still returns HTTP 503, and the in-memory cache remains empty.
3. **Incomplete metadata:** create metadata with a chunk count that does not match stored chunks. Confirm the read raises `DOCUMENT_CHUNKS_INVALID`, the route returns HTTP 503, no AI provider is called, and the invalid document is not cached.
4. **Orphaned chunks:** create a chunk subcollection without a valid parent metadata document. Confirm no document route can load it. Preserve it for investigation, then perform cleanup only through an approved staging-only administrative procedure. There is no automatic orphan scan in the current implementation.
5. **Successful rollback:** confirm a normal failed write leaves no metadata or chunks after cleanup and that a subsequent upload works normally.
