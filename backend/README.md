# Flashcards API migration

Flashcard generation is now split by input type:

- `POST /flashcards/generate` accepts authenticated JSON `{ "topic": "..." }` and generates cards directly from the topic. It does not accept or process PDFs. Topic length is limited to 500 characters and topic generation has its own rate limit.
- `POST /flashcards/from-pdf` accepts an authenticated multipart upload with the `pdf` field and performs PDF validation, extraction, diagnostics, and card generation. It remains under the PDF upload rate limit.

Both endpoints return `{ "flashcards": [{ "question": "...", "answer": "..." }] }` and use the shared flashcard response validation.

For migration compatibility, `POST /generate-flashcards` remains temporarily available as a PDF-only alias for `/flashcards/from-pdf`. New clients must use `/flashcards/generate` for topics and `/flashcards/from-pdf` for PDFs. The legacy alias can be removed after older PDF clients have migrated. All feature requests require the existing Firebase bearer-token authentication.
