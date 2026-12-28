"use client";
import { useEffect, useId, useRef, useState, type ClipboardEvent } from "react";
import { Button, Field } from "@/ui";
import { fetchImageFromUrl, releasePreview } from "../_lib/client";
import type { LocalMedia } from "../_lib/draft";

const ADDRESS = /^https?:\/\/\S+$/i;

export function useImageAddress(onFetched: (media: LocalMedia, address: string) => void) {
  const [address, setAddress] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const seq = useRef(0), running = useRef<AbortController | null>(null), done = useRef(onFetched);
  done.current = onFetched;
  useEffect(() => () => { seq.current += 1; running.current?.abort(); }, []);

  const start = async (raw: string) => {
    const url = raw.trim();
    setAddress(url);
    if (!ADDRESS.test(url)) return setError("Paste an address that starts with http:// or https://.");
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    const mine = ++seq.current;
    setBusy(true);
    setError(null);
    try {
      const media = await fetchImageFromUrl(url, controller.signal);
      if (mine !== seq.current) return releasePreview(media);
      done.current(media, url);
      setAddress("");
    } catch (e) { if (mine === seq.current) setError(e instanceof Error ? e.message : "Could not fetch that image."); }
    finally { if (mine === seq.current) setBusy(false); }
  };

  const onPaste = (e: ClipboardEvent) => {
    const text = e.clipboardData.getData("text").trim();
    if (ADDRESS.test(text)) { e.preventDefault(); void start(text); }
  };
  const cancel = () => { seq.current += 1; running.current?.abort(); running.current = null; setBusy(false); };
  return { address, setAddress, busy, error, start, onPaste, cancel };
}

export function ImageAddressField({ state }: { state: ReturnType<typeof useImageAddress> }) {
  const { address, setAddress, busy, error, start } = state, errorId = useId();
  const fetchNow = () => { if (!busy) void start(address); };
  return (
    <div className="space-y-1.5">
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Field label="Or paste an image address" data-testid="new-image-address" type="url" inputMode="url" placeholder="https://" value={address} onChange={(e) => setAddress(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); fetchNow(); } }} aria-describedby={error ? errorId : undefined} />
        </div>
        <Button variant="secondary" data-testid="new-image-address-fetch" onClick={fetchNow} disabled={busy} busy={busy}>{busy ? "Fetching…" : "Fetch"}</Button>
      </div>
      {error && <p id={errorId} role="alert" data-testid="new-image-address-error" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
