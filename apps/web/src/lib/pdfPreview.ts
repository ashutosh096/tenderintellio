/** Safe inline PDF Blob fetcher so Preview never triggers browser auto-downloads. */

export interface InlinePdfResult {
  blobUrl: string;
  revoke: () => void;
}

export async function fetchInlinePdfBlobUrl(
  url: string,
  signal?: AbortSignal,
): Promise<InlinePdfResult> {
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`Could not load PDF (HTTP ${res.status})`);
  }
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("text/html")) {
    throw new Error("Portal returned an HTML page instead of a PDF file.");
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength === 0) {
    throw new Error("Empty PDF response.");
  }
  const head = new TextDecoder("ascii").decode(new Uint8Array(buf, 0, Math.min(8, buf.byteLength)));
  if (!head.includes("%PDF") && !ct.includes("pdf") && !ct.includes("octet-stream")) {
    throw new Error("Response is not a valid PDF document.");
  }
  const pdfBlob = new Blob([buf], { type: "application/pdf" });
  const blobUrl = URL.createObjectURL(pdfBlob);
  return {
    blobUrl,
    revoke: () => URL.revokeObjectURL(blobUrl),
  };
}
