import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-hosted build for the KVM (deploy/kvm); Vercel and Netlify builds leave it unset.
  ...(process.env.NEXT_STANDALONE === "1" ? { output: "standalone" as const } : {}),
  serverExternalPackages: ["@prisma/client"],
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
      {
        protocol: "https",
        hostname: "avatar.iran.liara.run",
      },
      {
        protocol: "https",
        hostname: "img.clerk.com",
      },
    ],
    unoptimized: true,
  },
};

export default nextConfig;
