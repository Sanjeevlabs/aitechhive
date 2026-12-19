import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeUrl, groundCards } from "../scripts/grounding.mjs";

test("normalizeUrl strips fragment, utm params, trailing slash and host case", () => {
  assert.equal(
    normalizeUrl("https://Example.com/a/?utm_source=x&id=7#top"),
    "https://example.com/a/?id=7",
  );
  assert.equal(normalizeUrl("https://example.com/a/"), "https://example.com/a");
  assert.equal(normalizeUrl("not a url"), "");
  assert.equal(normalizeUrl(undefined), "");
});

test("groundCards keeps only cards whose source is a fed item", () => {
  const feed = [{ link: "https://news.test/story-1?utm_medium=rss" }, { link: "https://news.test/story-2" }];
  const cards = [
    { id: "a", source: { url: "https://news.test/story-1" } },
    { id: "b", source: { url: "https://news.test/story-2/" } },
    { id: "c", source: { url: "https://invented.test/story" } },
    { id: "d", source: {} },
    { id: "e" },
  ];
  assert.deepEqual(groundCards(cards, feed).map((c) => c.id), ["a", "b"]);
});

test("groundCards tolerates non-array input", () => {
  assert.deepEqual(groundCards(null, []), []);
});
