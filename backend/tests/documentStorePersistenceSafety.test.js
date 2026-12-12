const assert = require("node:assert/strict");
const documentPersistence = require("../services/documentPersistence");
const documentStore = require("../services/documentStore");

async function run() {
  documentStore._resetForTests();
  const originalLoad = documentPersistence.loadDocument;

  try {
    documentPersistence.loadDocument = async () => {
      const error = new Error("Persisted document chunks are incomplete or invalid");
      error.code = "DOCUMENT_CHUNKS_INVALID";
      throw error;
    };

    await assert.rejects(
      documentStore.getDocumentForUserAsync("incomplete-document", "test-user-1"),
      (error) => error.code === "DOCUMENT_CHUNKS_INVALID"
    );
    assert.equal(
      documentStore._size(),
      0,
      "a failed persisted read must not populate the in-memory cache"
    );
  } finally {
    documentPersistence.loadDocument = originalLoad;
    documentStore._resetForTests();
  }

  console.log("documentStorePersistenceSafety.test.js: all assertions passed");
}

module.exports = run();
