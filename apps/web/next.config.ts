import type { NextConfig } from "next";

const api = process.env.WALLY_API_URL;

const nextConfig: NextConfig = {
  images: { formats: ["image/avif", "image/webp"], qualities: [75] },
  transpilePackages: ["@wally/shared"],
  // Same origin for the browser, so the session cookie is never sent across sites.
  rewrites: async () => (api ? [{ source: "/api/wally/:path*", destination: `${api}/v1/:path*` }] : []),
  // The dashboard asks people to sign, so no other site may frame it.
  headers: async () => [{
    source: "/app",
    headers: [
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "Referrer-Policy", value: "no-referrer" },
    ],
  }],
};

export default nextConfig;
