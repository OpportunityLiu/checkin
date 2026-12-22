import type { NextConfig } from 'next'
const config: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  experimental: { cpus: 2, useTypeScriptCli: false },
  webpack(config, { isServer }) {
    // noVNC uses top-level await. Our console targets browsers with native async functions.
    if (!isServer) config.output.environment = { ...config.output.environment, asyncFunction: true }
    return config
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
        ],
      },
    ]
  },
}
export default config
