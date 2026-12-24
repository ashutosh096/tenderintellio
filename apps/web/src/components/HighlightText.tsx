import type { ReactNode } from "react";
import { GLUE_WORDS } from "../lib/queryDecomposer";
import { buildHighlightRegex } from "../lib/search";

/**
 * Safely splits text on whole-word keyword matches and highlights matches
 * without injecting HTML. Grammatical glue words are never highlighted.
 */
export function HighlightText({
  text,
  chips = [],
  query = "",
  highlightRx,
}: {
  text: string;
  chips?: string[];
  query?: string;
  highlightRx?: RegExp | null;
}): ReactNode {
  const rx = highlightRx !== undefined ? highlightRx : buildHighlightRegex(chips, query);
  if (!rx || !text) return text;
  const parts = text.split(rx);
  if (parts.length <= 1) return text;
  // Reset stateful global flag before iterating
  const testRx = new RegExp(`^(?:${rx.source})$`, "i");
  return (
    <>
      {parts.map((part, idx) =>
        part && testRx.test(part) && !GLUE_WORDS.has(part.trim().toLowerCase()) ? (
          <mark
            key={idx}
            data-testid="search-highlight"
            className="rounded bg-amber-100 px-0.5 font-semibold text-amber-950"
          >
            {part}
          </mark>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** Extracts a concise snippet around the first matched term in a long description. */
export function extractMatchedSnippet(
  description: string | null | undefined,
  highlightRx: RegExp | null,
  maxLen = 180,
): string | null {
  if (!description || !highlightRx) return null;
  const clean = description.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const findRx = new RegExp(highlightRx.source, "i");
  const m = findRx.exec(clean);
  if (!m || m.index === undefined) return null;
  const start = Math.max(0, m.index - 55);
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

