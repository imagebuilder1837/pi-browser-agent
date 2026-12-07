const db = new Promise((resolve, reject) => {
  const open = indexedDB.open("throwaway-pi-reconnect", 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore("sessions", { keyPath: "name" });
    open.result.createObjectStore("trace", { autoIncrement: true });
  };
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});

export async function record(event, fields = {}, session) {
  const entry = { at: Date.now(), event, ...fields };
  const tx = (await db).transaction(["sessions", "trace"], "readwrite");
  tx.objectStore("trace").add(entry);
  if (session) tx.objectStore("sessions").put(session);
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
}

export async function all(store) {
  const request = (await db).transaction(store).objectStore(store).getAll();
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
