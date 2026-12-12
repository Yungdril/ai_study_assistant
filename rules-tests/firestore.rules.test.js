const { readFileSync } = require("node:fs");
const { after, afterEach, before, beforeEach, test } = require("node:test");
const {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} = require("@firebase/rules-unit-testing");
const {
  deleteDoc,
  doc,
  getDoc,
  setDoc,
  updateDoc,
} = require("firebase/firestore");

const PROJECT_ID = "demo-smartpal-rules";
const OWNER_UID = "owner-user";
const OTHER_UID = "other-user";

let testEnv;

function conversationRef(firestore, conversationId = "owner-conversation") {
  return doc(firestore, "conversations", conversationId);
}

function nestedMessageRef(firestore, conversationId = "owner-conversation", messageId = "nested-message") {
  return doc(firestore, "conversations", conversationId, "messages", messageId);
}

function legacyMessageRef(firestore, messageId = "legacy-message") {
  return doc(firestore, "messages", messageId);
}

function documentSessionRef(firestore) {
  return doc(firestore, "documentSessions", "owner-session");
}

function chunkRef(firestore) {
  return doc(firestore, "chunks", "owner-chunk");
}

async function seedTestData() {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();

    await Promise.all([
      setDoc(conversationRef(db), {
        userId: OWNER_UID,
        title: "Owner conversation",
        model: "test-model",
        createdAt: 1,
        updatedAt: 1,
      }),
      setDoc(legacyMessageRef(db), {
        userId: OWNER_UID,
        userMessage: "Hello",
        aiReply: "Hi",
        createdAt: 1,
      }),
      setDoc(nestedMessageRef(db), {
        role: "user",
        content: "Nested owner message",
        createdAt: 1,
      }),
      setDoc(documentSessionRef(db), {
        userId: OWNER_UID,
        filename: "private.pdf",
      }),
      setDoc(chunkRef(db), {
        userId: OWNER_UID,
        content: "Private indexed content",
      }),
    ]);
  });
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync("firestore.rules", "utf8"),
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedTestData();
});

afterEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  await testEnv.cleanup();
});

test("1. unauthenticated clients cannot read or create conversations", async () => {
  const db = testEnv.unauthenticatedContext().firestore();

  await assertFails(getDoc(conversationRef(db)));
  await assertFails(setDoc(conversationRef(db, "anonymous-conversation"), {
    userId: OWNER_UID,
    title: "Denied",
    model: "test-model",
    createdAt: 2,
    updatedAt: 2,
  }));
});

test("2. conversation owners can create, read, update, and delete their own conversations", async () => {
  const db = testEnv.authenticatedContext(OWNER_UID).firestore();
  const ownConversation = conversationRef(db, "new-owner-conversation");

  await assertSucceeds(getDoc(conversationRef(db)));
  await assertSucceeds(setDoc(ownConversation, {
    userId: OWNER_UID,
    title: "Created by owner",
    model: "test-model",
    createdAt: 2,
    updatedAt: 2,
  }));
  await assertSucceeds(updateDoc(ownConversation, { title: "Renamed by owner", updatedAt: 3 }));
  await assertSucceeds(deleteDoc(ownConversation));
});

test("3. other users cannot read, update, or delete an owner's conversation", async () => {
  const db = testEnv.authenticatedContext(OTHER_UID).firestore();

  await assertFails(getDoc(conversationRef(db)));
  await assertFails(updateDoc(conversationRef(db), { title: "Other user edit" }));
  await assertFails(deleteDoc(conversationRef(db)));
});

test("4. conversation owners cannot transfer ownership through an update", async () => {
  const db = testEnv.authenticatedContext(OWNER_UID).firestore();

  await assertFails(updateDoc(conversationRef(db), { userId: OTHER_UID }));
});

test("5. legacy messages are owner-only and cannot have their owner changed", async () => {
  const ownerDb = testEnv.authenticatedContext(OWNER_UID).firestore();
  const otherDb = testEnv.authenticatedContext(OTHER_UID).firestore();

  await assertSucceeds(getDoc(legacyMessageRef(ownerDb)));
  await assertSucceeds(updateDoc(legacyMessageRef(ownerDb), { aiReply: "Updated by owner" }));
  await assertFails(updateDoc(legacyMessageRef(ownerDb), { userId: OTHER_UID }));
  await assertFails(getDoc(legacyMessageRef(otherDb)));
  await assertFails(deleteDoc(legacyMessageRef(otherDb)));
});

test("6. nested messages inherit parent conversation ownership and cannot be updated", async () => {
  const ownerDb = testEnv.authenticatedContext(OWNER_UID).firestore();
  const otherDb = testEnv.authenticatedContext(OTHER_UID).firestore();
  const newOwnerMessage = nestedMessageRef(ownerDb, "owner-conversation", "new-owner-message");

  await assertSucceeds(getDoc(nestedMessageRef(ownerDb)));
  await assertSucceeds(setDoc(newOwnerMessage, {
    role: "assistant",
    content: "Owner can append",
    createdAt: 2,
  }));
  await assertFails(updateDoc(nestedMessageRef(ownerDb), { content: "Edits are forbidden" }));
  await assertSucceeds(deleteDoc(newOwnerMessage));
  await assertFails(getDoc(nestedMessageRef(otherDb)));
  await assertFails(setDoc(nestedMessageRef(otherDb, "owner-conversation", "other-user-message"), {
    role: "user",
    content: "Denied",
    createdAt: 2,
  }));
  await assertFails(deleteDoc(nestedMessageRef(otherDb)));
});

test("7. frontend clients cannot access document sessions or chunks", async () => {
  const ownerDb = testEnv.authenticatedContext(OWNER_UID).firestore();
  const otherDb = testEnv.authenticatedContext(OTHER_UID).firestore();

  for (const db of [ownerDb, otherDb]) {
    await assertFails(getDoc(documentSessionRef(db)));
    await assertFails(setDoc(documentSessionRef(db), { userId: OWNER_UID }));
    await assertFails(getDoc(chunkRef(db)));
    await assertFails(setDoc(chunkRef(db), { userId: OWNER_UID, content: "Denied" }));
  }
});
