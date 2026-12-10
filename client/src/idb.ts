import type { PublicJwk } from "@shared/crypto";

const DB_NAME = "chatnest";
const DB_VERSION = 1;

type IdentityRecord = {
  privateKey: CryptoKey;
  publicJwk: PublicJwk;
};

let databasePromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("identity")) db.createObjectStore("identity");
        if (!db.objectStoreNames.contains("nonces")) db.createObjectStore("nonces");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        databasePromise = null;
        reject(request.error);
      };
    });
  }
  return databasePromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveIdentity(username: string, privateKey: CryptoKey, publicJwk: PublicJwk): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("identity", "readwrite");
  tx.objectStore("identity").put({ privateKey, publicJwk } satisfies IdentityRecord, username);
  await transactionDone(tx);
}

export async function loadIdentity(username: string): Promise<IdentityRecord | null> {
  const db = await openDb();
  const tx = db.transaction("identity", "readonly");
  const record = await requestToPromise(tx.objectStore("identity").get(username) as IDBRequest<IdentityRecord | undefined>);
  await transactionDone(tx);
  return record ?? null;
}

export async function loadNonces(): Promise<[string, string][]> {
  const db = await openDb();
  const tx = db.transaction("nonces", "readonly");
  const record = await requestToPromise(
    tx.objectStore("nonces").get("map") as IDBRequest<{ entries: [string, string][] } | undefined>,
  );
  await transactionDone(tx);
  return record?.entries ?? [];
}

export async function saveNonces(entries: [string, string][]): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("nonces", "readwrite");
  tx.objectStore("nonces").put({ entries }, "map");
  await transactionDone(tx);
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
