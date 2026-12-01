import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/api/"],
      },
      {
        userAgent: [
          "ClaudeBot",
          "meta-externalagent",
          "GoogleOther",
          "Reflectionbot",
          "Amazonbot",
          "DataForSeoBot",
          "SERankingBacklinksBot",
          "SemrushBot",
          "GPTBot",
          "CCBot",
          "Google-Extended",
          "Applebot-Extended",
          "Bytespider",
          "PerplexityBot",
        ],
        disallow: "/",
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
