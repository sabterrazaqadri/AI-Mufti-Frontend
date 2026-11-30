import type { MetadataRoute } from "next";

const SITE_URL = "https://digitalmufti.vercel.app";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      // Bulk scrapers and SEO crawlers that bring no readers but walk all
      // ~11,000 library pages; each page they miss in the cache wakes the
      // backend and the database. Search engines and the AI assistants people
      // ask questions in stay allowed.
      {
        userAgent: ["Bytespider", "CCBot", "AhrefsBot", "SemrushBot", "MJ12bot", "DotBot", "PetalBot", "DataForSeoBot"],
        disallow: "/",
      },
      {
        userAgent: "*",
        allow: "/",
        disallow: "/api/",
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
