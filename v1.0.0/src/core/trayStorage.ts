import { TrayItem } from '../types';
import { PrintPackingEngine } from './packingAlgorithm';

const DB_NAME = 'offline-idphoto-db';
const DB_VERSION = 1;
const STORE_NAME = 'tray_items';

type StoredTrayItem = Omit<TrayItem, 'previewUrl'>;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB 不可用'));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('打开 IndexedDB 失败'));
    };
  });

  return dbPromise;
}

function toStorable(item: TrayItem): StoredTrayItem {
  return {
    id: item.id,
    memberName: item.memberName,
    originalBlob: item.originalBlob,
    cutoutBlob: item.cutoutBlob,
    composedBlob: item.composedBlob,
    transform: item.transform ? { ...item.transform } : undefined,
    spec: { ...item.spec },
    printCount: item.printCount,
    selectedBg: {
      ...item.selectedBg,
      gradientStops: item.selectedBg.gradientStops
        ? [item.selectedBg.gradientStops[0], item.selectedBg.gradientStops[1]]
        : undefined
    },
    createdAt: item.createdAt
  };
}

export async function loadTrayItems(): Promise<TrayItem[]> {
  try {
    const db = await openDb();
    const rawItems = await new Promise<StoredTrayItem[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as StoredTrayItem[]) || []);
      req.onerror = () => reject(req.error);
    });

    rawItems.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const hydrated: TrayItem[] = [];
    for (const stored of rawItems) {
      let previewUrl = '';
      if (stored.composedBlob instanceof Blob && stored.composedBlob.size > 0) {
        previewUrl = URL.createObjectURL(stored.composedBlob);
      } else {
        try {
          const tempItem: TrayItem = { ...stored, previewUrl: '' };
          const canvas = await PrintPackingEngine.renderItemToCanvas(tempItem);
          previewUrl = canvas.toDataURL('image/jpeg', 0.9);
        } catch {
          previewUrl = stored.cutoutBlob instanceof Blob ? URL.createObjectURL(stored.cutoutBlob) : '';
        }
      }
      hydrated.push({
        ...stored,
        previewUrl
      });
    }

    return hydrated;
  } catch (err) {
    console.warn('[TrayStorage] 读取 IndexedDB 托盘数据失败，已降级为内存模式:', err);
    return [];
  }
}

export async function saveTrayItem(item: TrayItem): Promise<void> {
  try {
    const db = await openDb();
    const payload = toStorable(item);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(payload);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('[TrayStorage] 保存托盘项到 IndexedDB 失败:', err);
  }
}

export async function deleteTrayItem(id: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('[TrayStorage] 删除 IndexedDB 托盘项失败:', err);
  }
}

export async function clearTrayItems(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('[TrayStorage] 清空 IndexedDB 托盘失败:', err);
  }
}
