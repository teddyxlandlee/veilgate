import { createExampleApp } from './app.js';
import { createDemoHttpServer } from './http.js';
import { DEFAULT_DEMO_PASSWORD } from './login.js';

const rawPort = process.env.PORT ?? '8787';
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`PORT must be an integer between 1 and 65535 (got ${JSON.stringify(rawPort)})`);
  process.exit(1);
}

const password = process.env.VEILGATE_DEMO_PASSWORD || DEFAULT_DEMO_PASSWORD;
const app = await createExampleApp({ password });
const server = createDemoHttpServer(app);

server.on('error', (error) => {
  console.error(`[veilgate-example] server error: ${error.message}`);
  process.exitCode = 1;
});

server.listen(port, '127.0.0.1', () => {
  console.log('');
  console.log('Veilgate 最小示例已启动');
  console.log(`  地址：      http://127.0.0.1:${port}`);
  console.log(`  演示密码：  ${password}`);
  console.log('  使用：      访问 / → 点击登录 → 输入密码 → 点击“返回受保护页面”');
  console.log('  说明：      这是本地演示，不要直接部署到公网。');
  console.log('');
});
