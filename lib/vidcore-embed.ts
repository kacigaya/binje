import type { Locale } from "@/lib/i18n";

const EMBED_BASE = "https://vidcore.io";
const BINJE_THEME = "e11d48";

export type VidcoreEmbedMedia =
  | { type: "movie"; id: number; locale: Locale }
  | { type: "tv"; id: number; season: number; episode: number; locale: Locale };

export function vidcoreEmbedUrl(media: VidcoreEmbedMedia): string {
  const path =
    media.type === "movie"
      ? `movie/${media.id}`
      : `tv/${media.id}/${media.season}/${media.episode}`;
  const params = new URLSearchParams({
    theme: BINJE_THEME,
    autoPlay: "true",
    sub: media.locale,
  });
  return `${EMBED_BASE}/${path}?${params.toString()}`;
}
