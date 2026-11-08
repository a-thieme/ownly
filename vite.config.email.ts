import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist/email',
    lib: { entry: 'src/node/email-agent.ts', formats: ['es'], fileName: () => 'email-agent.js' },
    minify: false,
    rollupOptions: { external: [/^node:/, 'nodemailer', 'marked', 'sanitize-html'] },
  },
});
