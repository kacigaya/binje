import { expect, test } from "bun:test";
import { vidcoreEmbedUrl } from "@/lib/vidcore-embed";

test("movie embeds target the movie endpoint with the b!nje theme", () => {
  const url = new URL(vidcoreEmbedUrl({ type: "movie", id: 353486, locale: "en" }));
  expect(url.origin).toBe("https://vidcore.io");
  expect(url.pathname).toBe("/movie/353486");
  expect(url.searchParams.get("theme")).toBe("e11d48");
  expect(url.searchParams.get("autoPlay")).toBe("true");
});

test("tv embeds carry the season and episode in the path", () => {
  const url = new URL(vidcoreEmbedUrl({ type: "tv", id: 1399, season: 2, episode: 3, locale: "en" }));
  expect(url.pathname).toBe("/tv/1399/2/3");
  expect(url.searchParams.get("theme")).toBe("e11d48");
});

test("the locale becomes the default subtitle track", () => {
  expect(new URL(vidcoreEmbedUrl({ type: "movie", id: 1, locale: "fr" })).searchParams.get("sub")).toBe("fr");
  expect(new URL(vidcoreEmbedUrl({ type: "tv", id: 1, season: 1, episode: 1, locale: "en" })).searchParams.get("sub")).toBe("en");
});
