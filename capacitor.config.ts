import { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.novelist.app',
  appName: '小说器',
  webDir: '.', // 直接用当前目录的静态文件（无需构建）
  server: {
    androidScheme: 'https',
  },
};

export default config;
