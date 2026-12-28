import React, { useState, useEffect, useRef, useMemo } from "react";
import { AuthCard } from "./components/AuthCard.js";
import { MediaTable } from "./components/MediaTable.js";
import { DownloadQueueList, QueueItemState } from "./components/DownloadQueueList.js";
import { ChannelMediaItem } from "./types.js";

const API_BASE = "http://localhost:5000";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function App(): React.JSX.Element {
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [link, setLink] = useState("https://web.telegram.org/a/#-1003849411139");
  const [mediaItems, setMediaItems] = useState<ChannelMediaItem[]>([]);
  const [channelId, setChannelId] = useState<string | number>("");
  const [channelTitle, setChannelTitle] = useState<string>("");
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [scanning, setScanning] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [localDirectoryHandle, setLocalDirectoryHandle] = useState<any>(null);
  const [queue, setQueue] = useState<QueueItemState[]>([]);
  const [concurrency, setConcurrency] = useState<number>(2);

  const abortControllersRef = useRef<Map<number, AbortController>>(new Map());
  const wakeLockSentinelRef = useRef<any>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const isQueueRunningRef = useRef<boolean>(false);

  // Keep-Awake mechanism
  const acquireWakeLock = async () => {
    if ("wakeLock" in navigator) {
      try {
        if (!wakeLockSentinelRef.current || wakeLockSentinelRef.current.released) {
          const sentinel = await (navigator as any).wakeLock.request("screen");
          wakeLockSentinelRef.current = sentinel;
          setWakeLockActive(true);
          sentinel.addEventListener("release", () => setWakeLockActive(false));
        }
      } catch {}
    }

    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx && (!audioContextRef.current || audioContextRef.current.state === "suspended")) {
        if (!audioContextRef.current) {
          const ctx = new AudioCtx();
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.value = 440;
          gain.gain.value = 0.0001;
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start();
          audioContextRef.current = ctx;
        } else if (audioContextRef.current.state === "suspended") {
          await audioContextRef.current.resume();
        }
      }
    } catch {}
  };

  useEffect(() => {
    fetch(`${API_BASE}/api/auth/status`)
      .then((res) => res.json())
      .then((data) => setIsLoggedIn(data.authorized))
      .catch(() => setIsLoggedIn(false));

    acquireWakeLock();
  }, []);

  const selectedSizeGB = useMemo(() => {
    const selectedSet = new Set(selectedIds);
    const totalBytes = mediaItems
      .filter((item) => selectedSet.has(item.id))
      .reduce((sum, item) => sum + (item.fileSize || 0), 0);
    return (totalBytes / (1024 * 1024 * 1024)).toFixed(2);
  }, [mediaItems, selectedIds]);

  const handlePickLocalFolder = async () => {
    await acquireWakeLock();
    if ("showDirectoryPicker" in window) {
      try {
        const handle = await (window as any).showDirectoryPicker();
        setLocalDirectoryHandle(handle);
        setStatusMsg({ text: `Folder selected: "${handle.name}". Files will save directly here.` });
      } catch {}
    }
  };

  const handleScanChannel = async () => {
    await acquireWakeLock();
    setScanning(true);
    setStatusMsg({ text: "Scanning all files in Telegram chronological order..." });
    setMediaItems([]);
    setSelectedIds([]);

    try {
      const res = await fetch(`${API_BASE}/api/media/scan-channel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ link }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      setMediaItems(data.items);
      setChannelId(data.channelId);
      setChannelTitle(data.channelTitle);
      setSelectedIds(data.items.map((i: ChannelMediaItem) => i.id));

      const totalGB = (
        data.items.reduce((sum: number, i: ChannelMediaItem) => sum + (i.fileSize || 0), 0) /
        (1024 * 1024 * 1024)
      ).toFixed(2);

      setStatusMsg({ text: `Found ${data.items.length} files in "${data.channelTitle}" (${totalGB} GB total). Ready to download.` });
    } catch (e: any) {
      setStatusMsg({ text: e.message || "Failed to scan channel", error: true });
    } finally {
      setScanning(false);
    }
  };

  // Check if file already exists locally and is completely downloaded
  const checkExistingLocalFile = async (dirHandle: any, fileName: string, totalBytes: number): Promise<{ exists: boolean; size: number }> => {
    if (!dirHandle) return { exists: false, size: 0 };
    try {
      const fileHandle = await dirHandle.getFileHandle(fileName, { create: false });
      const file = await fileHandle.getFile();
      return { exists: true, size: file.size };
    } catch {
      return { exists: false, size: 0 };
    }
  };

  // Worker for downloading single file with Auto-Retry (Exponential Backoff + FLOOD_WAIT)
  const downloadSingleFile = async (
    item: QueueItemState,
    dirHandle: any,
    initialOffset: number = 0,
    maxRetries: number = 3
  ): Promise<void> => {
    let currentOffset = initialOffset;
    let attempt = 0;

    // 1. Skip Existing Check
    if (dirHandle && currentOffset === 0) {
      const localCheck = await checkExistingLocalFile(dirHandle, item.fileName, item.totalBytes);
      if (localCheck.exists && item.totalBytes > 0 && localCheck.size >= item.totalBytes) {
        setQueue((prev) =>
          prev.map((q) =>
            q.id === item.id
              ? {
                  ...q,
                  downloadedBytes: item.totalBytes,
                  percentage: 100,
                  speed: "0 MB/s",
                  eta: "Done",
                  status: "completed",
                  statusText: "Already Exists (Skipped)",
                }
              : q
          )
        );
        return;
      } else if (localCheck.exists && localCheck.size > 0 && localCheck.size < item.totalBytes) {
        // Resume from existing bytes on disk
        currentOffset = localCheck.size;
      }
    }

    while (attempt <= maxRetries) {
      const abortController = new AbortController();
      abortControllersRef.current.set(item.id, abortController);

      setQueue((prev) =>
        prev.map((q) =>
          q.id === item.id
            ? {
                ...q,
                status: "downloading",
                statusText: attempt > 0 ? `Retrying (${attempt}/${maxRetries})...` : undefined,
              }
            : q
        )
      );

      try {
        const streamUrl = `${API_BASE}/api/download/stream?channelId=${encodeURIComponent(String(channelId))}&messageId=${item.id}&offset=${currentOffset}`;

        let writable: any = null;
        if (dirHandle) {
          const fileHandle = await dirHandle.getFileHandle(item.fileName, { create: true });
          writable = await fileHandle.createWritable({ keepExistingData: currentOffset > 0 });
          if (currentOffset > 0) {
            await writable.seek(currentOffset);
          }
        }

        const response = await fetch(streamUrl, { signal: abortController.signal });

        if (response.status === 429) {
          const retryAfter = Number(response.headers.get("Retry-After")) || 5;
          if (writable) await writable.close();
          setQueue((prev) =>
            prev.map((q) =>
              q.id === item.id ? { ...q, statusText: `Telegram Rate Limit: Waiting ${retryAfter}s...` } : q
            )
          );
          await sleep(retryAfter * 1000);
          attempt++;
          continue;
        }

        if (!response.ok || !response.body) {
          throw new Error(`HTTP Error ${response.status}`);
        }

        const reader = response.body.getReader();
        let lastTime = Date.now();
        let lastBytes = currentOffset;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          if (writable) {
            await writable.write(value);
          }
          currentOffset += value.length;

          const now = Date.now();
          if (now - lastTime >= 800) {
            const diffSec = (now - lastTime) / 1000;
            const bytesPerSec = (currentOffset - lastBytes) / diffSec;
            const speed = `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`;

            let eta = "--";
            if (bytesPerSec > 0 && item.totalBytes > currentOffset) {
              const remSec = Math.round((item.totalBytes - currentOffset) / bytesPerSec);
              eta = `${Math.floor(remSec / 60)}m ${remSec % 60}s`;
            }

            lastBytes = currentOffset;
            lastTime = now;

            setQueue((prev) =>
              prev.map((q) =>
                q.id === item.id
                  ? {
                      ...q,
                      downloadedBytes: currentOffset,
                      percentage: item.totalBytes > 0 ? Math.round((currentOffset / item.totalBytes) * 100) : 50,
                      speed,
                      eta,
                      statusText: undefined,
                    }
                  : q
              )
            );
          }
        }

        if (writable) await writable.close();

        setQueue((prev) =>
          prev.map((q) =>
            q.id === item.id
              ? {
                  ...q,
                  downloadedBytes: item.totalBytes > 0 ? item.totalBytes : currentOffset,
                  percentage: 100,
                  speed: "0 MB/s",
                  eta: "Done",
                  status: "completed",
                  statusText: undefined,
                }
              : q
          )
        );
        return; // Success, exit retry loop
      } catch (err: any) {
        if (err.name === "AbortError") {
          // Intentionally stopped or cancelled by user
          return;
        }

        attempt++;
        if (attempt <= maxRetries) {
          const backoffDelay = Math.pow(2, attempt) * 1000; // 2s, 4s, 8s
          setQueue((prev) =>
            prev.map((q) =>
              q.id === item.id
                ? {
                    ...q,
                    statusText: `Network drop: Auto-retry in ${backoffDelay / 1000}s (${attempt}/${maxRetries})...`,
                  }
                : q
            )
          );
          await sleep(backoffDelay);
        } else {
          setQueue((prev) =>
            prev.map((q) =>
              q.id === item.id ? { ...q, status: "error", speed: "0 MB/s", statusText: "Failed after 3 retries" } : q
            )
          );
        }
      } finally {
        abortControllersRef.current.delete(item.id);
      }
    }
  };

  // Concurrent Worker Pool (Parallel execution up to `concurrency` slots)
  const processConcurrentQueue = async (initialItems: QueueItemState[]) => {
    if (isQueueRunningRef.current) return;
    isQueueRunningRef.current = true;

    let dirHandle = localDirectoryHandle;
    if (!dirHandle && "showDirectoryPicker" in window) {
      try {
        dirHandle = await (window as any).showDirectoryPicker();
        setLocalDirectoryHandle(dirHandle);
      } catch {
        isQueueRunningRef.current = false;
        return;
      }
    }

    let currentIndex = 0;

    const worker = async () => {
      while (currentIndex < initialItems.length) {
        const itemToProcess = initialItems[currentIndex++];
        if (itemToProcess) {
          await downloadSingleFile(itemToProcess, dirHandle, 0);
        }
      }
    };

    // Spawn concurrent workers
    const activeWorkers = Array.from({ length: Math.min(concurrency, initialItems.length) }, () => worker());
    await Promise.all(activeWorkers);

    isQueueRunningRef.current = false;
  };

  const handleStartDownloads = async () => {
    if (selectedIds.length === 0) {
      setStatusMsg({ text: "Please select at least one file to download.", error: true });
      return;
    }

    await acquireWakeLock();
    const selectedItems = mediaItems.filter((i) => selectedIds.includes(i.id));

    const initialQueue: QueueItemState[] = selectedItems.map((item) => ({
      id: item.id,
      fileName: item.fileName,
      totalBytes: item.fileSize,
      downloadedBytes: 0,
      percentage: 0,
      speed: "0 MB/s",
      eta: "--",
      status: "pending",
    }));

    setQueue(initialQueue);
    processConcurrentQueue(initialQueue);
  };

  const handleStopItem = (id: number) => {
    const controller = abortControllersRef.current.get(id);
    if (controller) {
      controller.abort();
      abortControllersRef.current.delete(id);
    }
    setQueue((prev) =>
      prev.map((q) => (q.id === id ? { ...q, status: "paused", speed: "0 MB/s", eta: "Paused", statusText: "Paused" } : q))
    );
  };

  const handleResumeItem = (id: number) => {
    const item = queue.find((q) => q.id === id);
    if (item) {
      downloadSingleFile(item, localDirectoryHandle, item.downloadedBytes);
    }
  };

  const handleCancelItem = (id: number) => {
    const controller = abortControllersRef.current.get(id);
    if (controller) {
      controller.abort();
      abortControllersRef.current.delete(id);
    }
    setQueue((prev) => prev.filter((q) => q.id !== id));
  };

  const handleClearCompleted = () => {
    setQueue((prev) => prev.filter((q) => q.status !== "completed"));
  };

  return (
    <div style={{ maxWidth: 740, margin: "30px auto", fontFamily: "system-ui, sans-serif", padding: "0 16px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
        <h2 style={{ margin: 0, color: "#0f172a" }}>Telegram Local Downloader</h2>
        <span
          style={{
            fontSize: "0.8rem",
            padding: "4px 8px",
            borderRadius: 4,
            backgroundColor: wakeLockActive ? "#dcfce7" : "#fef3c7",
            color: wakeLockActive ? "#166534" : "#92400e",
            fontWeight: 600,
          }}
        >
          {wakeLockActive ? "☕ Keep-Awake: ACTIVE" : "☕ Click to Enable Awake"}
        </span>
      </div>

      <AuthCard
        apiBase={API_BASE}
        isLoggedIn={isLoggedIn}
        onAuthorized={() => setIsLoggedIn(true)}
        onLogout={() => fetch(`${API_BASE}/api/auth/logout`, { method: "POST" }).then(() => setIsLoggedIn(false))}
      />

      {isLoggedIn && (
        <div style={{ background: "#fff", padding: 20, borderRadius: 8, boxShadow: "0 2px 8px rgba(0,0,0,0.06)" }}>
          <label style={{ fontWeight: 600, fontSize: "0.85rem" }}>Telegram Link</label>
          <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            <input
              style={{ flex: 1, padding: 8, borderRadius: 4, border: "1px solid #cbd5e1" }}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="https://web.telegram.org/a/#-1003849411139"
            />
            <button
              onClick={handleScanChannel}
              disabled={scanning}
              style={{ padding: "8px 16px", background: "#0f172a", color: "#fff", border: "none", borderRadius: 4, cursor: "pointer", fontWeight: 600 }}
            >
              {scanning ? "Scanning..." : "🔍 Scan Files"}
            </button>
          </div>

          <label style={{ fontWeight: 600, fontSize: "0.85rem" }}>Local Hard Drive Destination Folder</label>
          <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
            <input
              style={{ flex: 1, padding: 8, borderRadius: 4, border: "1px solid #cbd5e1", background: "#f8fafc" }}
              readOnly
              value={localDirectoryHandle ? `Folder: ${localDirectoryHandle.name}` : "Click Browse to select your folder (e.g. D:\\Y)"}
            />
            <button
              onClick={handlePickLocalFolder}
              style={{ padding: "8px 14px", background: "#e2e8f0", border: "1px solid #cbd5e1", borderRadius: 4, cursor: "pointer", fontWeight: 600 }}
            >
              📁 Browse...
            </button>
          </div>

          {statusMsg && (
            <div style={{ padding: "8px 12px", borderRadius: 4, marginBottom: 12, fontSize: "0.85rem", background: statusMsg.error ? "#fee2e2" : "#f0fdf4", color: statusMsg.error ? "#b91c1c" : "#166534" }}>
              {statusMsg.text}
            </div>
          )}

          {mediaItems.length > 0 && (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 8 }}>
                <span style={{ fontSize: "0.95rem", fontWeight: 700, color: "#1e293b" }}>
                  Channel: {channelTitle} ({mediaItems.length} files)
                </span>
                <button
                  type="button"
                  onClick={() => { setMediaItems([]); setSelectedIds([]); }}
                  style={{ padding: "4px 10px", fontSize: "0.8rem", backgroundColor: "#fee2e2", color: "#b91c1c", border: "1px solid #fecaca", borderRadius: 4, cursor: "pointer", fontWeight: 600 }}
                >
                  🗑️ Clear Scanned List
                </button>
              </div>

              <MediaTable
                items={mediaItems}
                selectedIds={selectedIds}
                onToggleSelect={(id) => setSelectedIds((prev) => (prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]))}
                onSelectAll={(ids) => setSelectedIds(ids)}
                onDeselectAll={() => setSelectedIds([])}
              />

              <button
                onClick={handleStartDownloads}
                disabled={selectedIds.length === 0}
                style={{
                  width: "100%",
                  padding: 12,
                  background: selectedIds.length > 0 ? "#0284c7" : "#94a3b8",
                  color: "#fff",
                  border: "none",
                  borderRadius: 4,
                  cursor: selectedIds.length > 0 ? "pointer" : "not-allowed",
                  fontWeight: 600,
                  marginTop: 14,
                }}
              >
                ⬇️ Download {selectedIds.length} Selected Files Directly to PC ({selectedSizeGB} GB)
              </button>
            </>
          )}

          {/* Queue with Concurrent Workers & Error Recovery */}
          <DownloadQueueList
            queue={queue}
            concurrency={concurrency}
            onConcurrencyChange={(c) => setConcurrency(c)}
            onStopItem={handleStopItem}
            onResumeItem={handleResumeItem}
            onCancelItem={handleCancelItem}
            onClearCompleted={handleClearCompleted}
          />
        </div>
      )}
    </div>
  );
}