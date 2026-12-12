const { initializeFirebaseAdmin } = require("../config/firebaseAdmin");
const fs = require("fs");
const os = require("os");
const path = require("path");

const COLLECTION = "documentSessions";

function getCollection() {
  return initializeFirebaseAdmin().firestore().collection(COLLECTION);
}

function isPersistenceRequested() {
  return (process.env.DOCUMENT_STORE_PERSISTENCE || "memory") === "firestore";
}

function hasCredentials() {
  const localKeyPath = path.join(
    os.homedir(),
    ".smartpal",
    "firebase-service-account.json"
  );
  return Boolean(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
      fs.existsSync(localKeyPath)
  );
}

function isPersistenceConfigured() {
  return isPersistenceRequested() && hasCredentials();
}

function requirePersistenceConfiguration() {
  if (isPersistenceRequested() && !hasCredentials()) {
    const error = new Error(
      "DOCUMENT_STORE_PERSISTENCE=firestore requires Firebase Admin credentials."
    );
    error.code = "FIREBASE_CREDENTIALS_MISSING";
    throw error;
  }
}

async function saveDocument(doc) {
  requirePersistenceConfiguration();
  if (!isPersistenceConfigured()) return false;

  const documentRef = getCollection().doc(doc.documentId);
  try {
    await documentRef.set({
      documentId: doc.documentId,
      userId: doc.userId,
      fileName: doc.fileName,
      pageCount: doc.pageCount,
      createdAt: doc.createdAt,
      expiresAt: doc.createdAt + doc.ttlMs,
      chunkCount: doc.chunks.length,
    });

    const chunksRef = documentRef.collection("chunks");
    for (let offset = 0; offset < doc.chunks.length; offset += 400) {
      const batch = initializeFirebaseAdmin().firestore().batch();
      doc.chunks.slice(offset, offset + 400).forEach((text, index) => {
        batch.set(chunksRef.doc(String(offset + index)), {
          chunkIndex: offset + index,
          text,
        });
      });
      await batch.commit();
    }
  } catch (error) {
    try {
      await deleteDocument(doc.documentId);
    } catch (cleanupError) {
      error.persistenceCleanupError = cleanupError.code || cleanupError.message;
    }
    throw error;
  }

  return true;
}

async function loadDocument(documentId, userId) {
  requirePersistenceConfiguration();
  if (!isPersistenceConfigured()) return undefined;

  const documentRef = getCollection().doc(documentId);
  const snapshot = await documentRef.get();
  if (!snapshot.exists) return undefined;

  const data = snapshot.data();
  if (data.userId !== userId || Date.now() >= data.expiresAt) {
    return undefined;
  }

  const chunksSnapshot = await documentRef.collection("chunks")
    .orderBy("chunkIndex", "asc")
    .get();
  const chunks = chunksSnapshot.docs.map((chunk) => chunk.data().text);
  if (
    chunks.length !== data.chunkCount ||
    chunks.some((chunk) => typeof chunk !== "string")
  ) {
    const error = new Error("Persisted document chunks are incomplete or invalid");
    error.code = "DOCUMENT_CHUNKS_INVALID";
    throw error;
  }

  return {
    documentId: data.documentId,
    userId: data.userId,
    fileName: data.fileName,
    pageCount: data.pageCount,
    chunks,
    createdAt: data.createdAt,
  };
}

async function deleteDocument(documentId) {
  requirePersistenceConfiguration();
  if (!isPersistenceConfigured()) return;

  const documentRef = getCollection().doc(documentId);
  const chunks = await documentRef.collection("chunks").get();
  for (let offset = 0; offset < chunks.docs.length; offset += 400) {
    const batch = initializeFirebaseAdmin().firestore().batch();
    chunks.docs.slice(offset, offset + 400).forEach((chunk) => batch.delete(chunk.ref));
    batch.delete(documentRef);
    await batch.commit();
  }
  if (chunks.empty) await documentRef.delete();
}

async function deleteExpiredDocuments() {
  requirePersistenceConfiguration();
  if (!isPersistenceConfigured()) return;

  const snapshot = await getCollection().where("expiresAt", "<=", Date.now()).limit(100).get();
  for (const document of snapshot.docs) {
    await deleteDocument(document.id);
  }
}

module.exports = {
  saveDocument,
  loadDocument,
  deleteDocument,
  deleteExpiredDocuments,
  isPersistenceConfigured,
};
