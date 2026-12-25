import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  root: 'src/client',
  build: {
    outDir: '../../dist/client',
    emptyOutDir: true,
    // 拆成多个小块：单块代码超过 1MB 时 esbuild 在 Windows 上会写系统临时文件再删除，
    // 常被杀软/索引器短暂占用报 "Access is denied"；分块后每块渲染输入都小于 1MB。
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('/node_modules/')) {
            if (normalized.includes('/node_modules/react/') || normalized.includes('/node_modules/react-dom/') || normalized.includes('/node_modules/scheduler/')) return 'vendor-react';
            if (normalized.includes('/node_modules/xlsx/')) return 'vendor-xlsx';
            if (normalized.includes('/node_modules/lucide-react/')) return 'vendor-icons';
            return 'vendor';
          }
          if (normalized.includes('/src/shared/')) return 'shared';
          if (normalized.includes('/src/client/pages/')) return 'pages';
          const componentSubdir = normalized.match(/\/src\/client\/components\/([^/]+)\//);
          if (componentSubdir) {
            const dir = componentSubdir[1];
            // 这些目录与根组件无互相引用，可独立分块；其余组件互相引用放同一块避免循环 chunk。
            return ['auth', 'quotations', 'sales', 'settings', 'stock'].includes(dir) ? `components-${dir}` : 'components';
          }
          if (normalized.includes('/src/client/components/')) return 'components';
          return undefined;
        },
      },
    },
  },
  server: {
    host: true,
    // 后端默认端口已经让给本机生产实例（52342），开发服务器另起一个，避免互抢。
    port: 52343,
    proxy: {
      '^/api/': 'http://127.0.0.1:52342',
      '/health': 'http://127.0.0.1:52342',
      '/files': 'http://127.0.0.1:52342',
    },
  },
});
