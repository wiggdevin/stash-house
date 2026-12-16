"use client";
/**
 * Save by web address on /new (Spec 3E): "or paste an image address" with a Fetch button, and a pasted http(s) address
 * on the file area. The server fetches the image; on success the form behaves as if that file had been picked. While a
 * fetch runs the button is busy and a press does nothing; a newer fetch (a paste) replaces the older one.
 */
import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import { fetchImageFromUrl, releasePreview } from "../_lib/client";
import type { LocalMedia } from "../_lib/draft";
import { Field, TextInput, pillClass } from "./fields";

const ADDRESS = /^https?:\/\/\S+$/i;

export function useImageAddress(onFetched: (media: LocalMedia, address: string) => void) {
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const running = useRef<AbortController | null>(null);
  const done = useRef(onFetched);
  done.current = onFetched;
  useEffect(
    () => () => {
      seq.current += 1;
      running.current?.abort();
    },
    [],
  );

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
    } catch (e) {
      if (mine === seq.current) setError(e instanceof Error ? e.message : "Could not fetch that image.");
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  };

  /** A pasted http(s) address on the file area fetches it; other pastes pass through. */
  const onPaste = (e: ClipboardEvent) => {
    const text = e.clipboardData.getData("text").trim();
    if (!ADDRESS.test(text)) return;
    e.preventDefault();
    void start(text);
  };

  /** A pick or a remove in the file area: a running fetch no longer applies. */
  const cancel = () => {
    seq.current += 1;
    running.current?.abort();
    running.current = null;
    setBusy(false);
  };

  return { address, setAddress, busy, error, start, onPaste, cancel };
}

export function ImageAddressField({ state }: { state: ReturnType<typeof useImageAddress> }) {
  const { address, setAddress, busy, error, start } = state;
  const fetchNow = () => {
    if (!busy) void start(address);
  };
  return (
    <Field label="or paste an image address">
      {(id) => (
        <div className="space-y-1.5">
          <div className="flex gap-2">
            <TextInput
              id={id}
              data-testid="new-image-address"
              type="url"
              inputMode="url"
              placeholder="https://"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                fetchNow();
              }}
              aria-describedby={error ? `${id}-error` : undefined}
            />
            <button type="button" data-testid="new-image-address-fetch" onClick={fetchNow} disabled={busy} aria-busy={busy} className={`${pillClass} h-10 shrink-0`}>
              {busy ? "Fetching…" : "Fetch"}
            </button>
          </div>
          {error ? (
            <p id={`${id}-error`} role="alert" data-testid="new-image-address-error" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      )}
    </Field>
  );
}
