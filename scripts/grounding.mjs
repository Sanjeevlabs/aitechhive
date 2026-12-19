// scripts/grounding.mjs
// Source-grounding guard for LLM-generated cards. A card is kept only if its
// source URL is one of the raw feed items the model was given, so the model
// cannot publish stories composed from background knowledge or invented links.

// Canonical form for comparing links: no fragment, no utm_* params,
// lower-case host, no trailing slash.
export function normalizeUrl(u) {
  if (typeof u !== "string" || !u.trim()) return "";
  try {
    const url = new URL(u.trim());
    url.hash = "";
    for (const k of [...url.searchParams.keys()]) {
      if (k.toLowerCase().startsWith("utm_")) url.searchParams.delete(k);
    }
    return url.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

export function groundCards(cards, feedItems) {
  const fed = new Set(feedItems.map((i) => normalizeUrl(i?.link)).filter(Boolean));
  return (Array.isArray(cards) ? cards : []).filter((c) => {
    const u = normalizeUrl(c?.source?.url);
    return u !== "" && fed.has(u);
  });
}
