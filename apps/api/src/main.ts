import { Logger } from '@nestjs/common';
import { API_BASE_PATH } from '@iok/contracts';
import { createApp } from './app.factory.js';
import { ConfigValidationError, loadConfig } from './config/app-config.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = await createApp(config);
  await app.listen(config.http.port, config.http.host);
  new Logger('Bootstrap').log(
    `IOK-HRMS API listening on ${config.http.host}:${config.http.port}${API_BASE_PATH} (${config.nodeEnv})`,
  );
}

bootstrap().catch((error: unknown) => {
  if (error instanceof ConfigValidationError) {
    // Variable names only; values are never printed.
    process.stderr.write(`${error.message}\n`);
  } else {
    process.stderr.write(
      `IOK-HRMS API failed to start: ${error instanceof Error ? error.name : 'UnknownError'}\n`,
    );
    if (error instanceof Error && process.env.NODE_ENV !== 'production') {
      process.stderr.write(`${error.stack ?? error.message}\n`);
    }
  }
  process.exit(1);
});
