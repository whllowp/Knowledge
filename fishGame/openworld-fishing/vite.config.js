import { defineConfig } from 'vite';
import { resolve } from 'node:path';

/**
 * Decision-model proxy (v6.5.0).
 *
 * The browser never sees the API key: this middleware holds it server-side and
 * forwards `/decision` to Alibaba Cloud Model Studio's System One endpoint
 * (`/compatible-mode/v1/systemone`). `/decision/health` tells the client whether
 * a key is configured, so the game silently falls back to its local provider.
 *
 *   DASHSCOPE_API_KEY   — the bearer token (required for cloud decisions)
 *   DASHSCOPE_WORKSPACE — workspace id, or set DECISION_MODEL_URL for a full URL
 *   DECISION_MODEL      — model id (default `decision-model`)
 */
function decisionProxy() {
  const key = process.env.DASHSCOPE_API_KEY || '';
  const model = process.env.DECISION_MODEL || 'decision-model';
  const url =
    process.env.DECISION_MODEL_URL ||
    (process.env.DASHSCOPE_WORKSPACE
      ? `https://${process.env.DASHSCOPE_WORKSPACE}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone`
      : '');

  const handler = async (req, res, next) => {
    if (!req.url?.startsWith('/decision')) return next();
    res.setHeader('content-type', 'application/json; charset=utf-8');

    if (req.url.startsWith('/decision/health')) {
      res.end(JSON.stringify({ ok: !!(key && url), model, endpoint: url ? 'configured' : 'unset' }));
      return;
    }
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.end(JSON.stringify({ error: 'POST only' }));
      return;
    }
    if (!key || !url) {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: 'decision model not configured' }));
      return;
    }

    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const upstream = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body,
      });
      const text = await upstream.text();
      res.statusCode = upstream.status;
      res.end(text);
    } catch (err) {
      res.statusCode = 502;
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
  };

  return {
    name: 'decision-proxy',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [
    decisionProxy(),
    {
      name: 'minify-html',
      apply: 'build',
      transformIndexHtml: {
        order: 'post',
        handler(html) {
          return html
            .replace(/<!--(?!\[)[\s\S]*?-->/g, '')
            .replace(/\n\s*\n/g, '\n')
            .replace(/\n[ \t]+/g, '\n');
        },
      },
    },
  ],
  // In production `three` is aliased to a copy with the shader paths this game
  // never uses removed (scripts/trim-three.mjs), so Rollup can drop their GLSL.
  resolve: {
    // match only the bare specifier so `three/addons/...` still resolves
    alias:
      command === 'build'
        ? [{ find: /^three$/, replacement: resolve(process.cwd(), '.build/three.trimmed.js') }]
        : [],
  },
  server: {
    host: '127.0.0.1',
    port: 5177,
    strictPort: true,
    open: false,
  },
  preview: {
    host: '127.0.0.1',
    port: 5178,
    strictPort: true,
  },
  css: {
    // modern targets let lightningcss drop legacy prefixes we never need
    lightningcss: { targets: { chrome: 110 << 16, firefox: 110 << 16, safari: 16 << 16 } },
  },
  // Strip debug output and go for the smallest possible tree-shaken bundle
  // (v6.1.0 size pass). Console calls are removed from the shipped build only.
  esbuild: {
    drop: ['console', 'debugger'],
    legalComments: 'none',
  },
  build: {
    target: 'esnext',
    sourcemap: false,
    minify: 'terser',
    cssMinify: 'lightningcss',
    reportCompressedSize: false,
    chunkSizeWarningLimit: 2048,
    terserOptions: {
      ecma: 2022,
      module: true,
      toplevel: true,
      compress: {
        passes: 5,
        drop_console: true,
        drop_debugger: true,
        ecma: 2022,
        booleans_as_integers: true,
        pure_getters: false,
        unsafe: false,
      },
      mangle: {
        toplevel: true,
        // Internals are marked with a leading underscore; `__` stays reserved
        // for the API surface the tests poke at.
        properties: { regex: /^_[a-zA-Z]/, reserved: [/^__/] },
      },
      format: { comments: false, ecma: 2022 },
    },
    rollupOptions: {
      // 'smallest' turns off moduleSideEffects, which drops the game's whole
      // entry (everything runs from side effects), so keep it explicitly on.
      treeshake: { preset: 'smallest', moduleSideEffects: true },
    },
  },
}));

